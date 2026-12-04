// Firestore wird injiziert, damit derselbe Transaktionsablauf automatisiert
// mit konkurrierenden Schreibvorgängen geprüft werden kann.
export function canonical(value) {
  if (value === undefined) return 'undefined';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (typeof value.toJSON === 'function') return canonical(value.toJSON());
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
}
const documentLimit = 900000;

function checkSize(data) {
  if (new TextEncoder().encode(JSON.stringify(data)).length > documentLimit) {
    throw new Error('Ein einzelnes Dokument der Vereinsserie nähert sich der Firestore-Größe.');
  }
}

// Der Index und alle geänderten Dokumente werden gemeinsam geschrieben.
export function createSeriesStorage({ ref, partRef, getDoc }) {
  function split(state) {
    const { seasons, current, ...metadata } = state;
    const parts = new Map();
    function add(key, data) {
      if (parts.has(key)) throw new Error('Doppelte ID im Turnierspeicher.');
      parts.set(key, { data });
      return key;
    }
    const index = (seasons || []).map(season => {
      const { days, ranking, ...details } = season;
      const prefix = encodeURIComponent(season.id);
      return {
        season: add(`season:${prefix}`, details),
        days: (days || []).map(day => add(`day:${prefix}:${encodeURIComponent(day.id)}`, day)),
        ranking: Object.entries(ranking || {}).map(([id, stats]) => ({
          id, key: add(`rank:${prefix}:${encodeURIComponent(id)}`, stats)
        }))
      };
    });
    const running = current ? add('current', current) : null;
    return { root: { ...metadata, seriesStorage: { version: 1, index, running } }, parts };
  }

  return {
    async read() {
      for (let attempt = 0; attempt < 3; attempt++) {
        const snap = await getDoc(ref);
        if (!snap.exists()) return { root: null, state: null };
        const root = snap.data();
        const { seriesStorage, ...metadata } = root;
        if (!seriesStorage) return { root, state: root };
        if (seriesStorage.version !== 1) throw new Error('Unbekanntes Speicherformat der Vereinsserie.');
        const { index, running } = seriesStorage;
        const keys = index.flatMap(item => [item.season, ...item.days, ...item.ranking.map(({ key }) => key)]);
        if (running) keys.push(running);
        const snapshots = await Promise.all(keys.map(key => getDoc(partRef(key))));
        const confirmation = await getDoc(ref);
        if (!confirmation.exists() || canonical(confirmation.data()) !== canonical(root)) continue;
        if (snapshots.some(part => !part.exists())) throw new Error('Der Turnierspeicher ist unvollständig.');
        const parts = new Map(keys.map((key, i) => [key, snapshots[i].data().data]));
        const seasons = index.map(item => ({
          ...parts.get(item.season),
          days: item.days.map(key => parts.get(key)),
          ranking: Object.fromEntries(item.ranking.map(({ id, key }) => [id, parts.get(key)]))
        }));
        return { root, state: { ...metadata, seasons, current: running ? parts.get(running) : null } };
      }
      throw new Error('Die Vereinsserie wurde während des Ladens geändert. Bitte erneut laden.');
    },
    write(transaction, payload, previousRoot, previousState, timestamp) {
      const { root, parts } = split(payload);
      const oldParts = previousRoot?.seriesStorage ? split(previousState).parts : new Map();
      const changed = [...parts].filter(([key, data]) => canonical(data) !== canonical(oldParts.get(key)));
      const removed = [...oldParts.keys()].filter(key => !parts.has(key));
      checkSize(root);
      changed.forEach(([, data]) => checkSize(data));
      const backup = previousRoot && !previousRoot.seriesStorage;
      if (changed.length + removed.length + (backup ? 2 : 1) > 500) {
        throw new Error('Zu viele Dokumente für eine gemeinsame Speicherung der Vereinsserie.');
      }
      if (backup) transaction.set(partRef('legacy-backup'), previousRoot);
      changed.forEach(([key, data]) => transaction.set(partRef(key), data));
      removed.forEach(key => transaction.delete(partRef(key)));
      transaction.set(ref, { ...root, updatedAt: timestamp });
    }
  };
}

export function createTournamentWriter({ db, ref, getState, setState, getActor, roles,
  runTransaction, getDoc, memberRef, serverTimestamp, render, notify, storage }) {
  let baseline = null, lastConfirmed = null, saving = false;
  const emptyState = () => ({ members: [], seasons: [], activeSeasonId: null, current: null });
  async function read() {
    if (storage) return storage.read();
    const snap = await getDoc(ref);
    const data = snap.exists() ? snap.data() : null;
    return { root: data, state: data };
  }
  function loaded(data, root = data) {
    baseline = canonical(root || null);
    lastConfirmed = data ? structuredClone(data) : null;
  }
  async function load() {
    const result = await read();
    loaded(result.state, result.root);
    return result.state;
  }
  return {
    loaded, load,
    async save({ render: shouldRender = true } = {}) {
      if (saving) throw new Error('Ein Speichervorgang läuft bereits. Bitte warten.');
      const actor = getActor();
      if (!actor) throw new Error('Administratorzugang erforderlich.');
      saving = true;
      const { updatedAt: _oldTimestamp, ...data } = getState();
      const payload = structuredClone(data);
      // Das bestehende Ein-Dokument-Modell hat eine feste Firestore-Größengrenze.
      try {
        if (!storage && new TextEncoder().encode(JSON.stringify(payload)).length > documentLimit) throw new Error('Der Turnierspeicher nähert sich der Firestore-Grenze. Nicht gespeichert; Historie muss kontrolliert archiviert werden.');
        await runTransaction(db, async transaction => {
          const [remote, member] = await Promise.all([transaction.get(ref), transaction.get(memberRef(actor))]);
          const account = member.exists() ? member.data() : null;
          if (!account || account.aktiv === false || !roles.includes(String(account.rolle).toLowerCase())) throw new Error('Keine aktive Verwaltungsberechtigung.');
          const remoteData = remote.exists() ? remote.data() : null;
          if (!storage && remoteData?.seriesStorage) throw new Error('Bitte die Vereinsserie neu laden. Das Speicherformat hat sich geändert.');
          // Vollständiger Quellstand zusätzlich zur Revision: erkennt auch ältere
          // App-Versionen, die noch keine Revision mitspeichern.
          if (canonical(remoteData) !== baseline) throw new Error('Ein anderer Administrator hat Daten geändert. Der aktuelle Stand wird neu geladen. Bitte Änderung erneut prüfen.');
          payload.revision = (remoteData?.revision || 0) + 1;
          if (storage) storage.write(transaction, payload, remoteData, lastConfirmed, serverTimestamp());
          else transaction.set(ref, { ...payload, updatedAt: serverTimestamp() });
        });
        // Ausschließlich den bestätigten Serverstand als nächste Basis verwenden.
        setState((await load()) || emptyState());
        if (shouldRender) render();
      } catch (error) {
        // Keine lokalen, ungespeicherten Ergebnisse als vermeintlichen Erfolg anzeigen.
        try {
          setState((await load()) || emptyState());
          render();
        } catch {
          setState(lastConfirmed ? structuredClone(lastConfirmed) : emptyState());
          render();
        }
        notify(error.message);
        throw error;
      } finally { saving = false; }
    }
  };
}
