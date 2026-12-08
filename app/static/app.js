"use strict";

const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];

const state = {
  round: null,
  lastMissed: [],
  config: { tts: false, spelling: false },
  learner: null,
  lessons: [],
  current: null, // {word_id, direction, prompt, box}
  englishText: "", // English text visible right now (for the speech fallback)
  answered: false,
  score: { correct: 0, almost: 0, wrong: 0 },
};

async function api(path, opts = {}) {
  const res = await fetch(path, opts);
  const body = res.headers.get("content-type")?.includes("json") ? await res.json() : null;
  if (!res.ok) throw new Error(body?.detail || `Fehler ${res.status}`);
  return body;
}

function el(tag, attrs = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") e.className = v;
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v);
  }
  for (const c of children) e.append(c);
  return e;
}

function msg(target, text, kind = "") {
  target.textContent = text;
  target.className = `msg ${kind}`;
}

// --- navigation -----------------------------------------------------------

function show(view) {
  $$("nav button").forEach((b) => b.classList.toggle("active", b.dataset.view === view));
  $$("main > section").forEach((s) => s.classList.toggle("hidden", s.id !== `view-${view}`));
  if (view === "lessons") loadLessons();
  if (view === "stats") loadStats();
}
$$("nav button").forEach((b) => b.addEventListener("click", () => show(b.dataset.view)));

// --- theme: automatic (system), light, dark ------------------------------

const THEMES = [["", "🌗", "automatisch"], ["light", "☀️", "hell"], ["dark", "🌙", "dunkel"]];
function applyTheme(t) {
  document.documentElement.dataset.theme = t;
  localStorage.setItem("theme", t);
  const [, icon, label] = THEMES.find(([k]) => k === t) || THEMES[0];
  $("#theme").textContent = icon;
  $("#theme").title = `Darstellung: ${label} (klicken zum Wechseln)`;
}
$("#theme").addEventListener("click", () => {
  const i = THEMES.findIndex(([k]) => k === (document.documentElement.dataset.theme || ""));
  applyTheme(THEMES[(i + 1) % THEMES.length][0]);
});
applyTheme(localStorage.getItem("theme") || "");

// --- learners -------------------------------------------------------------

async function loadLearners() {
  const list = await api("/api/learners");
  const sel = $("#learner");
  sel.replaceChildren(...list.map((l) => el("option", { value: l.id }, l.name)));
  if (!list.length) {
    sel.append(el("option", { value: "" }, "– bitte anlegen –"));
    state.learner = null;
    return;
  }
  const saved = localStorage.getItem("learner");
  state.learner = list.some((l) => String(l.id) === saved) ? Number(saved) : list[0].id;
  sel.value = state.learner;
}

$("#learner").addEventListener("change", (e) => {
  state.learner = Number(e.target.value) || null;
  localStorage.setItem("learner", state.learner);
  // Another person: back to the start page, nothing of the last session stays.
  stopQuiz();
  show("practice");
});

$("#add-learner").addEventListener("click", async () => {
  const name = prompt("Wie heißt du?");
  if (!name?.trim()) return;
  const l = await api("/api/learners", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name }),
  });
  localStorage.setItem("learner", l.id);
  await loadLearners();
  stopQuiz();
  show("practice");
});

// --- lesson pickers -------------------------------------------------------

function selectedLessons(picker) {
  return $$(`${picker} input:checked`).map((i) => Number(i.value));
}

function renderPicker(target, storageKey, onChange, cls = "chip") {
  let saved = JSON.parse(localStorage.getItem(storageKey) || "[]");
  if (state.lessons.length === 1) saved = [state.lessons[0].id];
  const box = $(target);
  if (!state.lessons.length) {
    box.replaceChildren(el("p", { class: "msg" }, "Noch keine Lektionen – unter „Lektionen“ eine Excel- oder CSV-Datei hochladen."));
    return;
  }
  box.replaceChildren(
    ...state.lessons.map((l) => {
      const input = el("input", { type: "checkbox", value: l.id });
      input.checked = saved.includes(l.id);
      input.addEventListener("change", () => {
        localStorage.setItem(storageKey, JSON.stringify(selectedLessons(target)));
        onChange?.();
      });
      if (cls === "tile") {
        return el("label", { class: "tile" }, input, el("span", { class: "tile-name" }, l.name), el("small", {}, `${l.words} Vokabeln`));
      }
      return el("label", { class: cls }, input, ` ${l.name} `, el("small", {}, `(${l.words})`));
    }),
  );
}

async function refreshLessons() {
  state.lessons = await api("/api/lessons");
  renderPicker("#lesson-picker", "practiceLessons", null, "tile");
  updateAllLabel();
  renderPicker("#stats-picker", "statsLessons", loadStats);
}

// --- speech ---------------------------------------------------------------

let player = null;
const audioUrl = (id) => `/api/audio/${id}?v=${state.config.audio_version || ""}`;
function speak() {
  const cur = state.current;
  if (!cur || !state.englishText) return;
  player?.pause();
  player = new Audio(audioUrl(cur.word_id));
  player.play().catch(() => browserSpeak(state.englishText));
}

function browserSpeak(text) {
  if (!("speechSynthesis" in window)) return;
  const u = new SpeechSynthesisUtterance(text.replaceAll(" / ", ", "));
  u.lang = "en-GB";
  u.rate = 0.9;
  speechSynthesis.cancel();
  speechSynthesis.speak(u);
}

$("#speak").addEventListener("click", () => {
  speak();
  activeInput()?.focus();
});

// --- practice -------------------------------------------------------------

const mode = () => $("input[name=mode]:checked").value;
const activeInput = () => (state.current?.direction === "de_en" ? $("#in-en") : $("#in-de"));
const MODE_LABEL = { de_en: "DE→EN", en_de: "EN→DE", random: "gemischt", retry: "Fehler wiederholen" };

function selectedWordCount() {
  const ids = selectedLessons("#lesson-picker");
  return state.lessons.filter((l) => ids.includes(l.id)).reduce((n, l) => n + l.words, 0);
}

// Questions in one pass: each word once, in mixed mode once in each direction.
const passSize = () => selectedWordCount() * (mode() === "random" ? 2 : 1);

function updateAllLabel() {
  const n = selectedWordCount();
  const hint = !n
    ? "jedes Wort einmal"
    : mode() === "random"
      ? `${n} Wörter, je einmal hin und zurück (${2 * n} Fragen)`
      : `${n} Wörter, jedes einmal`;
  $("#count-all").replaceChildren("Alle", el("small", {}, hint));
}
$("#lesson-picker").addEventListener("change", updateAllLabel);
document.querySelectorAll("input[name=mode]").forEach((i) => i.addEventListener("change", updateAllLabel));

// Question counter: any number from 1 to 500, remembered in the browser.
const COUNT_MIN = 1;
const COUNT_MAX = 500;
function countValue() {
  const n = Math.round(Number($("#count-n").value));
  return Math.min(COUNT_MAX, Math.max(COUNT_MIN, Number.isFinite(n) ? n : 10));
}
function setCount(n) {
  $("#count-n").value = Math.min(COUNT_MAX, Math.max(COUNT_MIN, n));
  localStorage.setItem("count", $("#count-n").value);
  $("input[name=count][value=fixed]").checked = true;
}
$("#count-minus").addEventListener("click", (e) => { e.preventDefault(); setCount(countValue() - 1); });
$("#count-plus").addEventListener("click", (e) => { e.preventDefault(); setCount(countValue() + 1); });
$("#count-n").addEventListener("focus", () => { $("input[name=count][value=fixed]").checked = true; });
$("#count-n").addEventListener("change", () => setCount(countValue()));
if (localStorage.getItem("count")) $("#count-n").value = localStorage.getItem("count");

// One practice round: its length, what was asked and what went wrong.
function newRound(retryPairs = null) {
  const choice = $("input[name=count]:checked").value;
  // A fixed count is asked exactly, repeating words once all were asked.
  const total = retryPairs
    ? retryPairs.length
    : choice === "endless"
      ? null
      : choice === "all"
        ? passSize()
        : countValue();
  state.round = {
    total, // null = no end
    asked: 0,
    seen: [],
    retry: retryPairs,
    missed: new Map(), // "id:dir" -> {prompt, expected, answer}
    lessons: state.lessons.filter((l) => selectedLessons("#lesson-picker").includes(l.id)).map((l) => l.name).join(", "),
    mode: retryPairs ? "retry" : mode(),
  };
  state.score = { correct: 0, almost: 0, wrong: 0 };
  state.current = null;
  updateScore();
}

async function startRound(retryPairs = null) {
  newRound(retryPairs);
  $("#setup").classList.add("hidden");
  $("#summary").classList.add("hidden");
  $("#quiz").classList.remove("hidden");
  await nextWord();
}

$("#start").addEventListener("click", async () => {
  if (!state.learner) return msg($("#setup-msg"), "Bitte zuerst oben mit ＋ eine Person anlegen.", "error");
  if (!selectedLessons("#lesson-picker").length) return msg($("#setup-msg"), "Bitte mindestens eine Lektion auswählen.", "error");
  msg($("#setup-msg"), "");
  await startRound();
});

function stopQuiz() {
  player?.pause();
  state.current = null;
  state.round = null;
  $("#quiz").classList.add("hidden");
  $("#summary").classList.add("hidden");
  $("#setup").classList.remove("hidden");
  msg($("#setup-msg"), "");
}

// "Beenden": with answers given, show how the round went first.
$("#stop").addEventListener("click", () => {
  const answered = state.score.correct + state.score.almost + state.score.wrong;
  if (state.round && answered) showSummary();
  else stopQuiz();
});

function updateScore() {
  for (const k of ["correct", "almost", "wrong"]) $(`#s-${k}`).textContent = state.score[k];
  const r = state.round;
  if (!r) return;
  const done = state.score.correct + state.score.almost + state.score.wrong;
  $("#progress").classList.toggle("endless", !r.total);
  $("#progress-text").textContent = r.total ? `${done} / ${r.total}` : `${done} beantwortet`;
  $("#progress-bar").style.width = r.total ? `${(100 * done) / r.total}%` : "0";
}

function renderBox(box) {
  $("#box").textContent = "★".repeat(box) + "☆".repeat(5 - box);
}

async function nextWord() {
  const r = state.round;
  if (r.total && r.asked >= r.total) return showSummary();
  const params = new URLSearchParams({
    learner: state.learner,
    lessons: selectedLessons("#lesson-picker").join(","),
    mode: mode(),
  });
  if (!r.retry) params.set("exclude", r.seen.join(","));
  if (state.current) params.set("last", state.current.word_id);
  if (r.retry) params.set("only", r.retry.filter((p) => !r.seen.includes(p)).join(",") || r.retry.join(","));
  let cur;
  try {
    cur = await api(`/api/next?${params}`);
  } catch (e) {
    stopQuiz();
    return msg($("#setup-msg"), e.message, "error");
  }
  r.asked++;
  r.seen.push(`${cur.word_id}:${cur.direction}`);
  // Once every word (in mixed mode: every word in both directions) was asked,
  // the next pass starts, so a longer count keeps going.
  if (!r.retry && r.seen.length >= passSize()) r.seen = [];
  state.current = cur;
  state.answered = false;
  const toEnglish = cur.direction === "de_en";
  const [given, asked] = toEnglish ? [$("#in-de"), $("#in-en")] : [$("#in-en"), $("#in-de")];
  given.value = cur.prompt;
  given.readOnly = true;
  asked.value = "";
  asked.readOnly = false;
  $("#field-en").classList.toggle("asked", toEnglish);
  $("#field-de").classList.toggle("asked", !toEnglish);
  $("#field-en").classList.remove("correct", "almost", "wrong");
  $("#field-de").classList.remove("correct", "almost", "wrong");
  // Order the fields so the given word is on top.
  $("#answer-form").prepend(toEnglish ? $("#field-de") : $("#field-en"));
  state.englishText = toEnglish ? "" : cur.prompt;
  $("#speak").disabled = toEnglish;
  $("#feedback").classList.add("hidden");
  $("#check").textContent = "Prüfen";
  renderBox(cur.box);
  asked.focus();
  if (!toEnglish && $("#autoplay").checked) speak();
}

// --- round summary ----------------------------------------------------------

const VERDICTS = [
  [0.9, "Super! 🌟"],
  [0.7, "Gut gemacht! 👍"],
  [0.5, "Weiter so, das wird! 💪"],
  [0, "Nicht aufgeben – nochmal üben hilft! 🙂"],
];

async function showSummary() {
  player?.pause();
  const r = state.round;
  const { correct, almost, wrong } = state.score;
  const total = correct + almost + wrong;
  // "fast richtig" counts half for the verdict.
  const quote = (correct + almost / 2) / total;
  $("#sum-title").textContent = VERDICTS.find(([min]) => quote >= min)[1];
  $("#sum-big").replaceChildren(el("b", {}, `${correct}`), ` von ${total} richtig`, almost ? `, ${almost} fast` : "");
  const pct = (n) => `${(100 * n) / total}%`;
  $("#sum-bar").replaceChildren(
    el("span", { class: "b-ok", style: `width:${pct(correct)}` }),
    el("span", { class: "b-almost", style: `width:${pct(almost)}` }),
    el("span", { class: "b-bad", style: `width:${pct(wrong)}` }),
  );
  $("#sum-legend").replaceChildren(
    el("li", {}, `✅ richtig: ${correct}`),
    el("li", {}, `🟡 fast: ${almost}`),
    el("li", {}, `❌ falsch: ${wrong}`),
  );
  const missed = [...r.missed.entries()];
  $("#sum-missed-box").classList.toggle("hidden", !missed.length);
  $("#sum-retry").classList.toggle("hidden", !missed.length);
  $("#sum-missed tbody").replaceChildren(
    ...missed.map(([, m]) =>
      el("tr", {}, el("td", {}, m.prompt), el("td", {}, "→"), el("td", {}, el("b", {}, m.expected), m.answer ? el("small", {}, ` (du: ${m.answer})`) : "")),
    ),
  );
  $("#quiz").classList.add("hidden");
  $("#summary").classList.remove("hidden");
  state.lastMissed = missed.map(([key]) => key);
  try {
    await api("/api/rounds", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ learner: state.learner, lessons: r.lessons, mode: r.mode, correct, almost, wrong }),
    });
  } catch {
    /* the summary is still shown; history just misses this round */
  }
  state.round = null;
}

$("#sum-retry").addEventListener("click", () => startRound(state.lastMissed));
$("#sum-again").addEventListener("click", () => startRound());
$("#sum-done").addEventListener("click", stopQuiz);

const FEEDBACK = {
  correct: ["Richtig! 🎉", ""],
  almost: ["Fast richtig – kleiner Tippfehler.", "Richtig geschrieben: "],
  case: ["Fast richtig – achte auf Groß- und Kleinschreibung.", "Richtig geschrieben: "],
  wrong: ["Leider falsch.", "Richtig wäre: "],
};

$("#answer-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (state.answered) return nextWord();
  if (!state.current) return;
  const cur = state.current;
  const input = activeInput();
  const r = await api("/api/answer", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ learner: state.learner, word_id: cur.word_id, direction: cur.direction, answer: input.value }),
  });
  state.answered = true;
  state.score[r.result]++;
  if (r.result !== "correct") {
    state.round.missed.set(`${cur.word_id}:${cur.direction}`, { prompt: cur.prompt, expected: r.expected, answer: input.value.trim() });
  }
  updateScore();
  renderBox(r.box);
  input.readOnly = true;
  input.closest(".field").classList.add(r.result);
  const [title, prefix] = FEEDBACK[r.hint === "case" ? "case" : r.result];
  const fb = $("#feedback");
  fb.className = `feedback ${r.result}`;
  fb.replaceChildren(el("strong", {}, title));
  if (r.result !== "correct" || r.expected.includes(" / ")) {
    fb.append(el("div", {}, prefix || "Alle richtigen Antworten: ", el("b", {}, r.expected)));
  }
  if (cur.direction === "de_en") {
    state.englishText = r.expected;
    $("#speak").disabled = false;
    if ($("#autoplay").checked) speak();
  }
  const last = state.round.total && state.round.asked >= state.round.total;
  $("#check").textContent = last ? "Auswertung ▶" : "Weiter ⏎";
  $("#check").focus();
});

// --- lessons view ---------------------------------------------------------

async function loadLessons() {
  await refreshLessons();
  const list = $("#lesson-list");
  if (!state.lessons.length) return list.replaceChildren(el("li", {}, "Noch keine Lektionen."));
  list.replaceChildren(
    ...state.lessons.map((l) =>
      el(
        "li",
        {},
        el("span", { class: "grow" }, `${l.name} `, el("small", {}, `${l.words} Vokabeln`)),
        el("button", { onclick: () => showWords(l), title: "Anhören" }, "🔊"),
        el("button", { onclick: () => editLesson(l) }, "Bearbeiten"),
        el("button", {
          class: "danger",
          onclick: async () => {
            if (!confirm(`Lektion „${l.name}“ mit allen Lernständen löschen?`)) return;
            await api(`/api/lessons/${l.id}`, { method: "DELETE" });
            $("#word-card").classList.add("hidden");
            closeEditor();
            loadLessons();
          },
        }, "Löschen"),
      ),
    ),
  );
}

async function showWords(lesson) {
  const words = await api(`/api/lessons/${lesson.id}/words`);
  $("#word-title").textContent = lesson.name;
  $("#word-table tbody").replaceChildren(
    ...words.map((w) =>
      el(
        "tr",
        {},
        el("td", {}, el("button", {
          class: "speak small",
          title: "Vorlesen",
          onclick: () => {
            player?.pause();
            player = new Audio(audioUrl(w.id));
            player.play().catch(() => browserSpeak(w.en_display));
          },
        }, "🔊")),
        el("td", {}, w.en_display),
        el("td", {}, w.de_display),
      ),
    ),
  );
  $("#word-card").classList.remove("hidden");
  $("#word-card").scrollIntoView({ behavior: "smooth" });
}

// --- lesson editor: upload preview, spell check, edit, save ---------------

// Words marked "passt so" stay accepted while the editor is open.
const editor = { id: null, accepted: new Set() };

function openEditor(title, id, name, words) {
  editor.id = id;
  editor.accepted.clear();
  $("#editor-title").textContent = title;
  $("#ed-name").value = name;
  $("#ed-table tbody").replaceChildren(...words.map((w) => editorRow(w.en, w.de)));
  if (!words.length) $("#ed-table tbody").append(editorRow("", ""));
  msg($("#ed-msg"), "");
  $("#word-card").classList.add("hidden");
  $("#editor").classList.remove("hidden");
  $("#editor").scrollIntoView({ behavior: "smooth" });
  spellcheckAll();
}

function closeEditor() {
  editor.id = null;
  $("#editor").classList.add("hidden");
}

function editorCell(value, lang) {
  const input = el("input", { lang, spellcheck: "false", autocapitalize: "off" });
  input.value = value;
  input.dataset.lang = lang;
  const issues = el("div", { class: "issues" });
  input.addEventListener("change", () => spellcheckRows([input.closest("tr")]));
  return el("td", {}, input, issues);
}

function editorRow(en, de) {
  const tr = el("tr", {}, editorCell(en, "en"), editorCell(de, "de"));
  tr.append(el("td", {}, el("button", { class: "danger", title: "Zeile löschen", onclick: () => { tr.remove(); updateSpellSummary(); } }, "✕")));
  return tr;
}

function rowWords(rows) {
  return rows.map((tr) => {
    const [en, de] = tr.querySelectorAll("input");
    return { en: en.value, de: de.value };
  });
}

function showIssues(td, allIssues) {
  const input = td.querySelector("input");
  const box = td.querySelector(".issues");
  const issues = allIssues.filter((i) => !editor.accepted.has(i.word));
  input.classList.toggle("misspelled", issues.length > 0);
  input.classList.toggle("accepted", issues.length === 0 && allIssues.length > 0);
  input.title = issues.length === 0 && allIssues.length > 0 ? "Vom Wörterbuch nicht gekannt, aber als richtig markiert" : "";
  box.replaceChildren(
    ...issues.map((i) =>
      el(
        "div",
        {},
        el("span", { class: "bad-word" }, i.word),
        i.suggestions.length ? " → " : " (unbekannt)",
        ...i.suggestions.map((s) =>
          el("button", {
            class: "suggestion",
            title: "Übernehmen",
            onclick: () => {
              input.value = input.value.replace(new RegExp(`(^|[^\\p{L}])${escapeRe(i.word)}(?![\\p{L}])`, "u"), `$1${s}`);
              spellcheckRows([td.closest("tr")]);
            },
          }, s),
        ),
        el("button", {
          class: "accept",
          title: "Das Wort stimmt so, das Wörterbuch kennt es nur nicht",
          onclick: () => {
            editor.accepted.add(i.word);
            spellcheckRows([td.closest("tr")]);
          },
        }, "✓ passt so"),
      ),
    ),
  );
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

async function spellcheckRows(rows) {
  if (!state.config.spelling || !rows.length) return;
  const result = await api("/api/spellcheck", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ words: rowWords(rows) }),
  });
  rows.forEach((tr, i) => {
    const [tdEn, tdDe] = tr.querySelectorAll("td");
    showIssues(tdEn, result[i].en);
    showIssues(tdDe, result[i].de);
  });
  updateSpellSummary();
}

function spellcheckAll() {
  return spellcheckRows([...$("#ed-table tbody").children]);
}

function updateSpellSummary() {
  if (!state.config.spelling) return msg($("#ed-spell"), "Rechtschreibprüfung nicht verfügbar.");
  const n = $$("#ed-table input.misspelled").length;
  msg(
    $("#ed-spell"),
    n
      ? `⚠️ ${n} Feld(er) mit unbekannten Wörtern – Vorschlag antippen oder „✓ passt so“. Speichern geht trotzdem.`
      : "✅ Rechtschreibung geprüft, nichts offen.",
    n ? "warn" : "ok",
  );
}

$("#file").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  const fd = new FormData();
  fd.append("file", file);
  fd.append("order", $("input[name=order]:checked").value);
  msg($("#file-msg"), "Lese Datei …");
  try {
    const r = await api("/api/lessons/read", { method: "POST", body: fd });
    msg($("#file-msg"), r.skipped ? `${r.skipped} Zeile(n) übersprungen (leer oder doppelt).` : "");
    openEditor("Neue Lektion prüfen", null, r.name, r.words);
  } catch (err) {
    msg($("#file-msg"), err.message, "error");
  }
  e.target.value = "";
});

$("#new-empty").addEventListener("click", () => openEditor("Neue Lektion", null, "", []));

async function editLesson(lesson) {
  const words = await api(`/api/lessons/${lesson.id}/words`);
  openEditor("Lektion bearbeiten", lesson.id, lesson.name, words);
}

$("#ed-add").addEventListener("click", () => {
  const tr = editorRow("", "");
  $("#ed-table tbody").append(tr);
  tr.querySelector("input").focus();
});

$("#ed-cancel").addEventListener("click", closeEditor);

$("#ed-save").addEventListener("click", async () => {
  // Check the latest edits first: a click on Speichern right after typing
  // would otherwise win against the check started when the field lost focus.
  $("#ed-save").disabled = true;
  try {
    await spellcheckAll();
  } finally {
    $("#ed-save").disabled = false;
  }
  // Unknown words never block saving: they only ask once.
  const n = $$("#ed-table input.misspelled").length;
  if (n && !confirm(`${n} Feld(er) enthalten Wörter, die das Wörterbuch nicht kennt. Trotzdem speichern?`)) return;
  try {
    const r = await api("/api/lessons", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: editor.id, name: $("#ed-name").value, words: rowWords([...$("#ed-table tbody").children]) }),
    });
    closeEditor();
    msg(
      $("#file-msg"),
      r.created
        ? `„${r.name}“ gespeichert mit ${r.added} Vokabeln.`
        : `„${r.name}“ gespeichert: ${r.added} neu/geändert, ${r.kept} unverändert, ${r.removed} entfernt.`,
      "ok",
    );
    loadLessons();
  } catch (err) {
    msg($("#ed-msg"), err.message, "error");
  }
});

// --- stats view -----------------------------------------------------------

const stars = (b) => (b ? "★".repeat(b) + "☆".repeat(5 - b) : "–");

async function loadRounds() {
  const list = $("#rounds");
  if (!state.learner) return list.replaceChildren();
  const rows = await api(`/api/rounds?learner=${state.learner}&limit=10`);
  if (!rows.length) return list.replaceChildren(el("li", {}, "Noch keine Runde beendet."));
  const fmt = new Intl.DateTimeFormat("de-AT", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
  list.replaceChildren(
    ...rows.map((r) => {
      const total = r.correct + r.almost + r.wrong;
      const pct = (n) => `${(100 * n) / total}%`;
      return el(
        "li",
        {},
        el(
          "div",
          { class: "grow" },
          el("div", {}, el("b", {}, `${r.correct} / ${total}`), " richtig", r.almost ? ` · ${r.almost} fast` : "", " ", el("small", {}, `· ${r.lessons} · ${MODE_LABEL[r.mode] || r.mode}`)),
          el(
            "div",
            { class: "bar small" },
            el("span", { class: "b-ok", style: `width:${pct(r.correct)}` }),
            el("span", { class: "b-almost", style: `width:${pct(r.almost)}` }),
            el("span", { class: "b-bad", style: `width:${pct(r.wrong)}` }),
          ),
        ),
        el("small", { class: "when" }, fmt.format(new Date(r.finished_at.replace(" ", "T") + "Z"))),
      );
    }),
  );
}

async function loadStats() {
  if (!state.lessons.length) await refreshLessons();
  loadRounds();
  const ids = selectedLessons("#stats-picker");
  const body = $("#stats-table tbody");
  if (!state.learner || !ids.length) {
    return body.replaceChildren(el("tr", {}, el("td", { colspan: 5 }, "Lektion(en) auswählen.")));
  }
  const rows = await api(`/api/stats?learner=${state.learner}&lessons=${ids.join(",")}`);
  body.replaceChildren(
    ...rows.map((r) =>
      el(
        "tr",
        {},
        el("td", {}, el("div", { class: "w-en" }, r.en), el("div", { class: "w-de" }, r.de)),
        el(
          "td",
          { class: "stars" },
          el("div", { title: "Deutsch → Englisch" }, el("small", {}, "→EN "), stars(r.box_de_en)),
          el("div", { title: "Englisch → Deutsch" }, el("small", {}, "→DE "), stars(r.box_en_de)),
        ),
        el("td", { class: "num" }, r.correct),
        el("td", { class: "num" }, r.almost),
        el("td", { class: r.wrong ? "num bad" : "num" }, r.wrong),
      ),
    ),
  );
}

// --- start ----------------------------------------------------------------

(async () => {
  state.config = await api("/api/config");
  await loadLearners();
  await refreshLessons();
})();
