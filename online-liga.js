import { getApp } from "https://www.gstatic.com/firebasejs/10.12.0/firebase-app.js";
import { getAuth, onAuthStateChanged, signInWithEmailAndPassword, signOut } from "https://www.gstatic.com/firebasejs/10.12.0/firebase-auth.js";
import { doc, getDoc, onSnapshot, runTransaction } from "https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js";
import { db } from "./auth-utils.js";

const auth = getAuth();
const league = doc(db, "onlineLiga", "aktuell");
const $ = id => document.getElementById(id);
const empty = () => ({ players: [], rounds: [], published: 0 });
let state = empty();
let manager = false;
let busy = false;
let preview = null;
let loaded = false;
let clubPlayers = [];

function node(tag, value) {
  const element = document.createElement(tag);
  element.textContent = value;
  return element;
}

function status(message, error = false) {
  $("status").textContent = message;
  $("status").classList.toggle("error", error);
}

function drawSchedule(players, random = Math.random) {
  const order = players.map(player => player.id);
  for (let index = order.length - 1; index > 0; index--) {
    const other = Math.floor(random() * (index + 1));
    [order[index], order[other]] = [order[other], order[index]];
  }
  if (order.length % 2) order.push(null);
  return Array.from({ length: order.length - 1 }, () => {
    const matches = [];
    let bye = null;
    for (let index = 0; index < order.length / 2; index++) {
      const a = order[index], b = order[order.length - 1 - index];
      if (a && b) matches.push({ a, b });
      else bye = a || b;
    }
    order.splice(1, 0, order.pop());
    return { matches, bye };
  });
}

function standings(current) {
  const rows = new Map(current.players.map(player => [player.id, {
    ...player, games: 0, won: 0, lost: 0, points: 0
  }]));
  const results = current.rounds.slice(0, current.published)
    .flatMap(round => round.matches).filter(match => Number.isInteger(match.scoreA));
  for (const { a, b, scoreA, scoreB } of results) {
    const first = rows.get(a), second = rows.get(b);
    first.games++;
    second.games++;
    first.won += scoreA;
    first.lost += scoreB;
    second.won += scoreB;
    second.lost += scoreA;
    (scoreA > scoreB ? first : second).points += 2;
  }
  const compare = (a, b) => b.points - a.points ||
    (b.won - b.lost) - (a.won - a.lost) || b.won - a.won;
  const ranked = [...rows.values()].sort(compare);
  for (let start = 0; start < ranked.length;) {
    let end = start + 1;
    while (end < ranked.length && compare(ranked[start], ranked[end]) === 0) end++;
    const tied = ranked.slice(start, end);
    const headToHead = new Map(tied.map(player => [player.id, 0]));
    const shared = results.filter(match => headToHead.has(match.a) && headToHead.has(match.b));
    if (shared.length === tied.length * (tied.length - 1) / 2) {
      for (const match of shared) {
        const winner = match.scoreA > match.scoreB ? match.a : match.b;
        headToHead.set(winner, headToHead.get(winner) + 2);
      }
    }
    tied.sort((a, b) => headToHead.get(b.id) - headToHead.get(a.id) ||
      a.name.localeCompare(b.name, "de"));
    tied.forEach((player, index) => {
      player.place = index && headToHead.get(player.id) === headToHead.get(tied[index - 1].id)
        ? tied[index - 1].place : start + index + 1;
    });
    ranked.splice(start, tied.length, ...tied);
    start = end;
  }
  return ranked;
}

function validScore(a, b) {
  return [a, b].every(value => Number.isInteger(value) && value >= 0 && value <= 4) &&
    ((a === 4) !== (b === 4));
}

function renderRound(round, index, host, editable) {
  const players = new Map(state.players.map(player => [player.id, player]));
  host.replaceChildren();
  if (!round) {
    host.append(node("p", "Es wurde noch kein Spieltag veröffentlicht."));
    return;
  }
  round.matches.forEach((match, slot) => {
    const first = players.get(match.a), second = players.get(match.b);
    const card = node("article", "");
    card.className = "match";
    card.append(node("h3", first.name + " gegen " + second.name),
      node("p", "Scolia · " + first.scolia + " / " + second.scolia));
    const score = node("p", match.scoreA === undefined ? "Offen" : match.scoreA + " : " + match.scoreB);
    score.className = "score";
    card.append(score);
    if (editable) {
      const form = document.createElement("form");
      form.className = "scoreform";
      const fields = [first, second].map((player, side) => {
        const label = node("label", player.name);
        const input = document.createElement("input");
        input.type = "number";
        input.min = 0;
        input.max = 4;
        input.required = true;
        input.value = (side === 0 ? match.scoreA : match.scoreB) ?? "";
        label.append(input);
        form.append(label);
        return input;
      });
      const save = node("button", "Ergebnis speichern");
      save.disabled = busy;
      form.append(save);
      form.addEventListener("submit", event => {
        event.preventDefault();
        const [scoreA, scoreB] = fields.map(input => input.valueAsNumber);
        if (!validScore(scoreA, scoreB)) return status("Ein Spieler braucht genau vier gewonnene Legs.", true);
        change(current => {
          const latest = current.rounds[index]?.matches[slot];
          if (index >= current.published || latest?.a !== match.a || latest?.b !== match.b ||
            latest.scoreA !== match.scoreA || latest.scoreB !== match.scoreB) {
            throw new Error("Die Partie wurde zwischenzeitlich geändert.");
          }
          Object.assign(latest, { scoreA, scoreB });
        }, "Ergebnis gespeichert.");
      });
      card.append(form);
    }
    host.append(card);
  });
  if (round.bye) host.append(node("p", "Spielfrei · " + players.get(round.bye).name));
}

function render() {
  const ranking = standings(state).map(player => {
    const row = document.createElement("tr");
    [player.place, player.name, player.games, player.won + ":" + player.lost,
      player.won - player.lost, player.points].forEach(value => row.append(node("td", value)));
    return row;
  });
  $("ranking").replaceChildren(...ranking);
  $("table").hidden = !ranking.length;
  $("tableEmpty").hidden = Boolean(ranking.length);
  const selector = $("round");
  const selected = Math.min(Number(selector.value || state.published - 1), state.published - 1);
  selector.replaceChildren(...state.rounds.slice(0, state.published).map((_, index) => {
    const option = node("option", "Spieltag " + (index + 1));
    option.value = index;
    return option;
  }));
  selector.value = selected;
  $("roundPicker").hidden = !state.published;
  renderRound(state.rounds[selected], selected, $("matches"), manager && loaded);
  $("admin").hidden = !manager;
  $("add").hidden = Boolean(state.rounds.length);
  if ($("clubPicker")) $("clubPicker").hidden = Boolean(state.rounds.length);
  $("add").querySelector("button").disabled = busy || !loaded;
  $("players").replaceChildren(...state.players.map(player => {
    const item = node("li", player.name + " · " + player.scolia + " ");
    if (!state.rounds.length) {
      const remove = node("button", "Entfernen");
      remove.type = "button";
      remove.disabled = busy || !loaded;
      remove.setAttribute("aria-label", player.name + " entfernen");
      remove.onclick = () => change(current => {
        if (current.rounds.length) throw new Error("Der erste Spieltag ist bereits veröffentlicht.");
        current.players = current.players.filter(entry => entry.id !== player.id);
      }, "Spieler entfernt.");
      item.append(remove);
    }
    return item;
  }));
  const complete = state.rounds.length > 0 && state.published >= state.rounds.length;
  $("draw").disabled = busy || !loaded || state.players.length < 2 || complete;
  $("publish").disabled = busy || !loaded;
  $("publish").hidden = !preview;
  $("drawHint").textContent = complete ? "Alle Spieltage sind veröffentlicht." :
    state.rounds.length ? "Die nächsten Paarungen folgen der ursprünglichen Auslosung." :
    "Die Liste schließt mit der Veröffentlichung des ersten Spieltags.";
  $("preview").replaceChildren();
  if (preview) renderRound(preview.rounds[preview.index], preview.index, $("preview"), false);
}

async function change(mutator, message) {
  if (busy || !manager || !loaded) return;
  busy = true;
  render();
  try {
    await runTransaction(db, async transaction => {
      const snapshot = await transaction.get(league);
      const current = snapshot.exists() ? snapshot.data() : empty();
      mutator(current);
      transaction.set(league, current);
    });
    preview = null;
    status(message);
    return true;
  } catch (error) {
    status(error.code ? "Speichern fehlgeschlagen. Prüfe Verbindung und Admin-Freigabe." : error.message, true);
    return false;
  } finally {
    busy = false;
    render();
  }
}

$("round").onchange = render;
$("draw").onclick = () => {
  preview = {
    index: state.published,
    players: state.players.map(player => player.id).join(","),
    rounds: state.rounds.length ? state.rounds : drawSchedule(state.players)
  };
  render();
};

$("publish").onclick = async () => {
  const plan = preview;
  if (!plan) return;
  const saved = await change(current => {
    if (current.published !== plan.index || current.players.map(player => player.id).join(",") !== plan.players) {
      throw new Error("Die Liga wurde geändert. Bitte öffne eine neue Vorschau.");
    }
    if (!current.rounds.length) current.rounds = plan.rounds;
    current.published++;
  }, "Spieltag veröffentlicht.");
  if (saved && state.published > plan.index) {
    $("round").value = plan.index;
    render();
  }
};

function clubProfiles(rows) {
  const eligible = new Set(["mitglied", "captain", "kassenwart", "admin"]);
  return rows.flatMap(({ document }) => {
    if (!document) return [];
    const fields = document.fields || {};
    const field = key => (fields[key]?.stringValue || "").trim();
    if (fields.aktiv?.booleanValue === false || !eligible.has(field("rolle").toLowerCase())) return [];
    const name = field("nickname") || [field("vorname"), field("nachname")].filter(Boolean).join(" ");
    const scolia = field("scoliaName");
    return name || scolia ? [{ name: name || scolia, scolia }] : [];
  }).sort((a, b) => a.name.localeCompare(b.name, "de"));
}

async function loadClubPlayers(user) {
  const picker = $("clubPlayer");
  if (!picker) return;
  picker.disabled = true;
  picker.replaceChildren(node("option", "Vereinsprofile werden geladen …"));
  $("clubHint").textContent = "";
  try {
    const project = getApp().options.projectId;
    const token = await user.getIdToken();
    const response = await fetch("https://firestore.googleapis.com/v1/projects/" +
      encodeURIComponent(project) + "/databases/(default)/documents:runQuery", {
      method: "POST",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify({ structuredQuery: {
        from: [{ collectionId: "mitglieder" }],
        select: { fields: ["aktiv", "rolle", "nickname", "vorname", "nachname", "scoliaName"]
          .map(fieldPath => ({ fieldPath })) }
      } })
    });
    if (!response.ok) throw new Error("Vereinsprofile konnten nicht geladen werden.");
    const profiles = clubProfiles(await response.json());
    if (!manager || auth.currentUser?.uid !== user.uid) return;
    clubPlayers = profiles;
    const placeholder = node("option", "Spieler aus dem Verein auswählen");
    placeholder.value = "";
    picker.replaceChildren(placeholder, ...profiles.map((profile, index) => {
      const option = node("option", profile.name + " · " + (profile.scolia || "Scolia-Name fehlt"));
      option.value = index;
      return option;
    }));
    picker.disabled = !profiles.length;
    $("clubHint").textContent = profiles.length ? "Die Felder werden aus dem Vereinsprofil übernommen." :
      "Es wurden keine aktiven Vereinsprofile gefunden.";
  } catch {
    if (!manager || auth.currentUser?.uid !== user.uid) return;
    picker.replaceChildren(node("option", "Vereinsprofile nicht verfügbar"));
    $("clubHint").textContent = "Du kannst Spieler weiterhin manuell eintragen.";
  }
}

$("clubPlayer")?.addEventListener("change", event => {
  const value = event.currentTarget.value;
  if (!value) {
    $("add").reset();
    return;
  }
  const profile = clubPlayers[Number(value)];
  if (!profile) return;
  const fields = $("add").elements;
  fields.namedItem("name").value = profile.name;
  fields.namedItem("scolia").value = profile.scolia;
  if (!profile.scolia) fields.namedItem("scolia").focus();
});

$("add").onsubmit = async event => {
  event.preventDefault();
  const data = new FormData(event.currentTarget);
  const name = data.get("name").trim(), scolia = data.get("scolia").trim();
  if (!name || !scolia || name.length > 40 || scolia.length > 50) {
    return status("Bitte Anzeigename (maximal 40 Zeichen) und Scolia-Name (maximal 50 Zeichen) eingeben.", true);
  }
  const id = crypto.randomUUID();
  const saved = await change(current => {
    if (current.rounds.length) throw new Error("Der erste Spieltag ist bereits veröffentlicht.");
    if (current.players.length >= 32) throw new Error("Maximal 32 Spieler pro Saison.");
    if (current.players.some(player => player.scolia.toLowerCase() === scolia.toLowerCase())) {
      throw new Error("Dieser Scolia-Name ist bereits eingetragen.");
    }
    current.players.push({ id, name, scolia });
  }, "Spieler hinzugefügt.");
  if (saved) {
    $("add").reset();
    if ($("clubPlayer")) $("clubPlayer").value = "";
  }
};

$("login").onsubmit = async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const data = new FormData(form);
  const submit = form.querySelector("button");
  submit.disabled = true;
  try {
    await signInWithEmailAndPassword(auth, data.get("email").trim(), data.get("password"));
    form.reset();
  } catch {
    status("Anmeldung fehlgeschlagen. Prüfe die Zugangsdaten und die Firebase-Freigabe.", true);
  } finally {
    submit.disabled = false;
  }
};
$("logout").onclick = () => signOut(auth).catch(() => status("Abmelden fehlgeschlagen.", true));

onAuthStateChanged(auth, async user => {
  manager = false;
  preview = null;
  $("session").hidden = !user;
  $("login").hidden = Boolean(user);
  render();
  if (!user) return;
  try {
    const access = await getDoc(doc(db, "onlineLigaAdmins", user.uid));
    if (auth.currentUser?.uid !== user.uid) return;
    manager = access.data()?.enabled === true;
    if (!manager) status("Dieses Konto hat keine Liga-Freigabe.", true);
    render();
    if (manager) await loadClubPlayers(user);
  } catch {
    status("Die Liga-Freigabe konnte nicht geprüft werden.", true);
  }
});

onSnapshot(league, snapshot => {
  const firstLoad = !loaded;
  const next = snapshot.exists() ? snapshot.data() : empty();
  if (preview && (next.published !== preview.index ||
    next.players.map(player => player.id).join(",") !== preview.players)) preview = null;
  state = next;
  loaded = true;
  if (firstLoad && !$("status").classList.contains("error")) status("");
  render();
}, () => {
  loaded = false;
  status("Ligadaten sind derzeit nicht erreichbar. Bitte lade die Seite erneut.", true);
  render();
});
