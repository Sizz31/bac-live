/**
 * BAC Live — Safari-Friendly Persistent Database Layer
 *
 * Uses IndexedDB as primary storage with transparent localStorage mirroring
 * and automatic fallback (handles Safari Private Browsing / quota edge cases).
 */

(function (root) {
  'use strict';

  const DB_NAME = 'bac-live-db';
  const DB_VERSION = 1;
  const LS_KEY = 'bac_live_state_v1';

  const STORES = {
    META: 'meta',
    SAVED_DRINKS: 'savedDrinks',
    DRINKS: 'drinks',
  };

  let dbInstance = null;
  let idbAvailable = true;

  function openDB() {
    if (!idbAvailable || typeof indexedDB === 'undefined') {
      return Promise.resolve(null);
    }
    if (dbInstance) return Promise.resolve(dbInstance);

    return new Promise((resolve) => {
      try {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = (event) => {
          const db = event.target.result;
          if (!db.objectStoreNames.contains(STORES.META)) {
            db.createObjectStore(STORES.META, { keyPath: 'key' });
          }
          if (!db.objectStoreNames.contains(STORES.SAVED_DRINKS)) {
            db.createObjectStore(STORES.SAVED_DRINKS, { keyPath: 'id' });
          }
          if (!db.objectStoreNames.contains(STORES.DRINKS)) {
            const drinkStore = db.createObjectStore(STORES.DRINKS, { keyPath: 'id' });
            drinkStore.createIndex('startTime', 'startTime', { unique: false });
            drinkStore.createIndex('sessionId', 'sessionId', { unique: false });
            drinkStore.createIndex('dateKey', 'dateKey', { unique: false });
          }
        };
        req.onsuccess = () => {
          dbInstance = req.result;
          dbInstance.onversionchange = () => {
            dbInstance.close();
            dbInstance = null;
          };
          resolve(dbInstance);
        };
        req.onerror = () => {
          idbAvailable = false;
          resolve(null);
        };
        req.onblocked = () => {
          idbAvailable = false;
          resolve(null);
        };
      } catch (_err) {
        idbAvailable = false;
        resolve(null);
      }
    });
  }

  function requestPersistence() {
    try {
      if (navigator.storage && typeof navigator.storage.persist === 'function') {
        navigator.storage.persist().catch(() => {});
      }
    } catch (_err) {
      // Ignore unsupported environments
    }
  }

  function readLocalFallback() {
    try {
      const raw = localStorage.getItem(LS_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch (_err) {
      return null;
    }
  }

  function writeLocalFallback(state) {
    try {
      localStorage.setItem(LS_KEY, JSON.stringify(state));
    } catch (_err) {
      // Ignore quota or private mode failures
    }
  }

  function idbGetAll(db, storeName) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readonly');
      const store = tx.objectStore(storeName);
      const req = store.getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  }

  async function loadAllState(defaultProfile, defaultSavedDrinks) {
    requestPersistence();
    const fallback = readLocalFallback();
    const db = await openDB();

    if (db) {
      try {
        const [metaRows, savedRows, drinkRows] = await Promise.all([
          idbGetAll(db, STORES.META),
          idbGetAll(db, STORES.SAVED_DRINKS),
          idbGetAll(db, STORES.DRINKS),
        ]);

        const metaMap = {};
        for (const row of metaRows) {
          metaMap[row.key] = row.value;
        }

        const hasIdbData =
          metaRows.length > 0 || savedRows.length > 0 || drinkRows.length > 0;

        if (hasIdbData) {
          const state = {
            profile: Object.assign({}, defaultProfile, metaMap.profile || {}),
            activeSessionId: metaMap.activeSessionId || generateId('sess'),
            savedDrinks:
              savedRows.length > 0
                ? savedRows.sort((a, b) => (a.order ?? 999) - (b.order ?? 999))
                : defaultSavedDrinks.map((d, i) => Object.assign({ order: i }, d)),
            drinks: drinkRows.sort((a, b) => a.startTime - b.startTime),
            storageEngine: 'IndexedDB',
          };
          writeLocalFallback({
            profile: state.profile,
            activeSessionId: state.activeSessionId,
            savedDrinks: state.savedDrinks,
            drinks: state.drinks,
          });
          return state;
        }
      } catch (_err) {
        idbAvailable = false;
      }
    }

    if (fallback) {
      return {
        profile: Object.assign({}, defaultProfile, fallback.profile || {}),
        activeSessionId: fallback.activeSessionId || generateId('sess'),
        savedDrinks:
          Array.isArray(fallback.savedDrinks) && fallback.savedDrinks.length > 0
            ? fallback.savedDrinks
            : defaultSavedDrinks.map((d, i) => Object.assign({ order: i }, d)),
        drinks: Array.isArray(fallback.drinks)
          ? fallback.drinks.sort((a, b) => a.startTime - b.startTime)
          : [],
        storageEngine: db ? 'IndexedDB' : 'localStorage',
      };
    }

    const initial = {
      profile: Object.assign({}, defaultProfile),
      activeSessionId: generateId('sess'),
      savedDrinks: defaultSavedDrinks.map((d, i) => Object.assign({ order: i }, d)),
      drinks: [],
      storageEngine: db ? 'IndexedDB' : 'localStorage',
    };
    await saveFullState(initial);
    return initial;
  }

  async function saveFullState(state) {
    const snapshot = {
      profile: state.profile,
      activeSessionId: state.activeSessionId,
      savedDrinks: state.savedDrinks.map((d, i) => Object.assign({}, d, { order: i })),
      drinks: state.drinks,
    };

    // Always mirror to localStorage as instant Safari safety fallback
    writeLocalFallback(snapshot);

    const db = await openDB();
    if (!db) return 'localStorage';

    return new Promise((resolve) => {
      try {
        const tx = db.transaction(
          [STORES.META, STORES.SAVED_DRINKS, STORES.DRINKS],
          'readwrite'
        );
        const metaStore = tx.objectStore(STORES.META);
        const savedStore = tx.objectStore(STORES.SAVED_DRINKS);
        const drinkStore = tx.objectStore(STORES.DRINKS);

        metaStore.put({ key: 'profile', value: snapshot.profile });
        metaStore.put({ key: 'activeSessionId', value: snapshot.activeSessionId });

        savedStore.clear();
        for (const item of snapshot.savedDrinks) {
          savedStore.put(item);
        }

        drinkStore.clear();
        for (const drink of snapshot.drinks) {
          drinkStore.put(drink);
        }

        tx.oncomplete = () => resolve('IndexedDB');
        tx.onerror = () => resolve('localStorage');
        tx.onabort = () => resolve('localStorage');
      } catch (_err) {
        resolve('localStorage');
      }
    });
  }

  function generateId(prefix) {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return `${prefix}-${crypto.randomUUID().slice(0, 12)}`;
    }
    return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  }

  root.BACStorage = {
    loadAllState,
    saveFullState,
    generateId,
  };
})(typeof self !== 'undefined' ? self : this);
