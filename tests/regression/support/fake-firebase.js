// A small in-page stand-in for the Firebase compat SDK (auth + Firestore), enough to drive
// the app's sync code in tests. Its data lives in localStorage under FAKE_STORE_KEY so it
// survives page reloads, like a real backend would.
//
// Options (read from localStorage key FAKE_OPTIONS_KEY at startup):
//   user:                 { uid, email, displayName } or null
//   authDelayMs:          delay before onAuthStateChanged fires (default 0)
//   firstSnapshotEmptyFromCache: deliver an empty fromCache snapshot before the real one
//   profileWriteHangs:    users/{uid} writes never resolve (like offline)
//   writeAckDelayMs:      delay before write promises resolve (a slow connection)
export function installFakeFirebase() {
  const FAKE_STORE_KEY = '__fake_firestore';
  const FAKE_OPTIONS_KEY = '__fake_firebase_options';

  const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
  const isPlainObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value);
  const readJson = (key, fallback) => {
    try {
      return JSON.parse(localStorage.getItem(key) || 'null') ?? fallback;
    } catch {
      return fallback;
    }
  };

  const options = readJson(FAKE_OPTIONS_KEY, {});
  const store = readJson(FAKE_STORE_KEY, {});
  const persist = () => localStorage.setItem(FAKE_STORE_KEY, JSON.stringify(store));

  const fake = {
    store,
    writes: [],
    listeners: [],
    persist,
    notify() {
      fake.listeners.forEach((listener) => listener.deliver());
    },
    /** A write made by someone else (collaborator / another device). */
    remoteSet(path, payload, { merge = true } = {}) {
      applySet(path, payload, merge);
      persist();
      fake.notify();
    },
    remoteDelete(path) {
      delete store[path];
      persist();
      fake.notify();
    }
  };
  window.__fakeFirebase = fake;

  const resolveSentinels = (existing, value) => {
    if (isPlainObject(value) && Array.isArray(value.__arrayUnion)) {
      const base = Array.isArray(existing) ? existing.slice() : [];
      value.__arrayUnion.forEach((item) => {
        if (!base.includes(item)) base.push(item);
      });
      return base;
    }
    return clone(value);
  };

  const deepMerge = (target, source) => {
    const output = isPlainObject(target) ? { ...target } : {};
    Object.entries(source).forEach(([key, value]) => {
      if (isPlainObject(value) && !Array.isArray(value.__arrayUnion) && isPlainObject(output[key])) {
        output[key] = deepMerge(output[key], value);
      } else {
        output[key] = resolveSentinels(output[key], value);
      }
    });
    return output;
  };

  const assertNoUndefined = (value, path = '') => {
    if (value === undefined) throw new Error(`Unsupported field value: undefined (${path})`);
    if (Array.isArray(value)) value.forEach((item, index) => assertNoUndefined(item, `${path}[${index}]`));
    else if (isPlainObject(value)) Object.entries(value).forEach(([key, item]) => assertNoUndefined(item, `${path}.${key}`));
  };

  function applySet(path, payload, merge) {
    assertNoUndefined(payload);
    store[path] = merge ? deepMerge(store[path], payload) : deepMerge({}, payload);
  }

  const collectionOf = (path) => path.split('/')[0];
  const idOf = (path) => path.split('/')[1];
  const docsIn = (collection) =>
    Object.keys(store)
      .filter((path) => collectionOf(path) === collection)
      .map((path) => ({ path, id: idOf(path), data: store[path] }));

  const snapshotOf = (docs, fromCache = false) => ({
    docs: docs.map((doc) => ({
      id: doc.id,
      ref: makeDocRef(`${collectionOf(doc.path)}/${doc.id}`),
      exists: true,
      data: () => clone(doc.data)
    })),
    metadata: { fromCache, hasPendingWrites: false },
    forEach(callback) {
      this.docs.forEach(callback);
    }
  });

  function makeDocRef(path) {
    return {
      id: idOf(path),
      path,
      set(payload, setOptions = {}) {
        fake.writes.push({ type: 'set', path, payload: clone(payload), merge: !!setOptions.merge });
        if (path.startsWith('users/') && options.profileWriteHangs) {
          return new Promise(() => {});
        }
        applySet(path, payload, !!setOptions.merge);
        persist();
        setTimeout(() => fake.notify(), 0);
        // Like Firestore, the change is visible locally at once; the promise resolves when
        // the server acknowledges it.
        const ackDelay = Number(options.writeAckDelayMs) || 0;
        return ackDelay > 0 ? new Promise((resolve) => setTimeout(resolve, ackDelay)) : Promise.resolve();
      },
      delete() {
        fake.writes.push({ type: 'delete', path });
        delete store[path];
        persist();
        setTimeout(() => fake.notify(), 0);
        return Promise.resolve();
      },
      get() {
        const data = store[path];
        return Promise.resolve({ id: idOf(path), exists: data !== undefined, data: () => clone(data) });
      },
      onSnapshot(next) {
        let lastSerialized;
        let active = true;
        let started = false;
        const listener = {
          deliver() {
            if (!active || !started) return;
            const data = store[path];
            const serialized = JSON.stringify(data === undefined ? null : data);
            if (serialized === lastSerialized) return;
            lastSerialized = serialized;
            next({
              id: idOf(path),
              exists: data !== undefined,
              data: () => clone(data),
              metadata: { fromCache: false, hasPendingWrites: false }
            });
          }
        };
        fake.listeners.push(listener);
        setTimeout(() => {
          started = true;
          listener.deliver();
        }, 0);
        return () => {
          active = false;
          fake.listeners = fake.listeners.filter((item) => item !== listener);
        };
      }
    };
  }

  function makeQuery(collection, filter) {
    const matching = () =>
      docsIn(collection).filter(({ data }) => {
        if (!filter) return true;
        const value = data?.[filter.field];
        if (filter.op === 'array-contains') return Array.isArray(value) && value.includes(filter.value);
        if (filter.op === '==') return value === filter.value;
        return false;
      });

    return {
      get() {
        return Promise.resolve(snapshotOf(matching()));
      },
      onSnapshot(next) {
        let lastSerialized = null;
        let active = true;
        let started = false;
        const listener = {
          deliver() {
            if (!active || !started) return;
            const docs = matching();
            const serialized = JSON.stringify(docs);
            if (serialized === lastSerialized) return;
            lastSerialized = serialized;
            next(snapshotOf(docs));
          }
        };
        fake.listeners.push(listener);
        setTimeout(() => {
          if (options.firstSnapshotEmptyFromCache) {
            next(snapshotOf([], true));
            setTimeout(() => {
              started = true;
              listener.deliver();
            }, 300);
            return;
          }
          started = true;
          listener.deliver();
        }, 0);
        return () => {
          active = false;
          fake.listeners = fake.listeners.filter((item) => item !== listener);
        };
      }
    };
  }

  const db = {
    enablePersistence: () => Promise.resolve(),
    collection(collection) {
      return {
        doc: (id) => makeDocRef(`${collection}/${id}`),
        where: (field, op, value) => makeQuery(collection, { field, op, value })
      };
    },
    batch() {
      const ops = [];
      return {
        set(ref, payload, setOptions = {}) {
          ops.push(() => ref.set(payload, setOptions));
        },
        delete(ref) {
          ops.push(() => ref.delete());
        },
        commit() {
          ops.forEach((op) => op());
          return Promise.resolve();
        }
      };
    }
  };

  let currentUser = options.user || null;
  let authCallback = null;
  const auth = {
    onAuthStateChanged(callback) {
      authCallback = callback;
      setTimeout(() => callback(currentUser), Number(options.authDelayMs) || 0);
      return () => {};
    },
    getRedirectResult: () => Promise.resolve(null),
    signOut() {
      currentUser = null;
      if (authCallback) authCallback(null);
      return Promise.resolve();
    }
  };

  const firestore = () => db;
  firestore.FieldValue = { arrayUnion: (...values) => ({ __arrayUnion: values }) };

  window.firebase = {
    initializeApp: () => ({}),
    auth: () => auth,
    firestore
  };
}
