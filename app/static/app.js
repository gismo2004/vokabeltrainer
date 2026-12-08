"use strict";

const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];

const state = {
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

$("#start").addEventListener("click", async () => {
  if (!state.learner) return msg($("#setup-msg"), "Bitte zuerst oben mit ＋ eine Person anlegen.", "error");
  if (!selectedLessons("#lesson-picker").length) return msg($("#setup-msg"), "Bitte mindestens eine Lektion auswählen.", "error");
  msg($("#setup-msg"), "");
  state.score = { correct: 0, almost: 0, wrong: 0 };
  updateScore();
  $("#setup").classList.add("hidden");
  $("#quiz").classList.remove("hidden");
  await nextWord();
});

function stopQuiz() {
  player?.pause();
  state.current = null;
  $("#quiz").classList.add("hidden");
  $("#setup").classList.remove("hidden");
  msg($("#setup-msg"), "");
}
$("#stop").addEventListener("click", stopQuiz);

function updateScore() {
  for (const k of ["correct", "almost", "wrong"]) $(`#s-${k}`).textContent = state.score[k];
}

function renderBox(box) {
  $("#box").textContent = "★".repeat(box) + "☆".repeat(5 - box);
}

async function nextWord() {
  const params = new URLSearchParams({
    learner: state.learner,
    lessons: selectedLessons("#lesson-picker").join(","),
    mode: mode(),
  });
  if (state.current) params.set("exclude", state.current.word_id);
  let cur;
  try {
    cur = await api(`/api/next?${params}`);
  } catch (e) {
    stopQuiz();
    return msg($("#setup-msg"), e.message, "error");
  }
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

const FEEDBACK = {
  correct: ["Richtig! 🎉", ""],
  almost: ["Fast richtig – kleiner Tippfehler.", "Richtig geschrieben: "],
  case: ["Fast richtig – achte auf Groß- und Kleinschreibung.", "Richtig geschrieben: "],
  wrong: ["Leider falsch.", "Richtig wäre: "],
};

$("#answer-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (state.answered) return nextWord();
  const cur = state.current;
  const input = activeInput();
  const r = await api("/api/answer", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ learner: state.learner, word_id: cur.word_id, direction: cur.direction, answer: input.value }),
  });
  state.answered = true;
  state.score[r.result]++;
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
  $("#check").textContent = "Weiter ⏎";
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

async function loadStats() {
  if (!state.lessons.length) await refreshLessons();
  const ids = selectedLessons("#stats-picker");
  const body = $("#stats-table tbody");
  if (!state.learner || !ids.length) {
    return body.replaceChildren(el("tr", {}, el("td", { colspan: 3 }, "Lektion(en) auswählen.")));
  }
  const rows = await api(`/api/stats?learner=${state.learner}&lessons=${ids.join(",")}`);
  // Three narrow columns so everything fits on a phone without scrolling.
  body.replaceChildren(
    ...rows.map((r) =>
      el(
        "tr",
        {},
        el("td", {}, el("div", { class: "w-en" }, r.en), el("div", { class: "w-de" }, r.de)),
        el(
          "td",
          { class: "stars" },
          el("div", { title: "Deutsch → Englisch" }, el("small", {}, "DE→EN "), stars(r.box_de_en)),
          el("div", { title: "Englisch → Deutsch" }, el("small", {}, "EN→DE "), stars(r.box_en_de)),
        ),
        el(
          "td",
          { class: "counts" },
          el("span", { class: "c-ok", title: "richtig" }, `✅ ${r.correct}`),
          el("span", { class: "c-almost", title: "fast richtig" }, `🟡 ${r.almost}`),
          el("span", { class: r.wrong ? "c-bad has" : "c-bad", title: "falsch" }, `❌ ${r.wrong}`),
        ),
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
