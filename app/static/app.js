"use strict";

const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];

const state = {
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
  if (!$("#view-stats").classList.contains("hidden")) loadStats();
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
});

// --- lesson pickers -------------------------------------------------------

function selectedLessons(picker) {
  return $$(`${picker} input:checked`).map((i) => Number(i.value));
}

function renderPicker(target, storageKey, onChange) {
  const saved = JSON.parse(localStorage.getItem(storageKey) || "[]");
  const box = $(target);
  if (!state.lessons.length) {
    box.replaceChildren(el("p", { class: "msg" }, "Noch keine Lektionen – lade unter „Lektionen“ eine CSV-Datei hoch."));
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
      return el("label", { class: "chip" }, input, ` ${l.name} `, el("small", {}, `(${l.words})`));
    }),
  );
}

async function refreshLessons() {
  state.lessons = await api("/api/lessons");
  renderPicker("#lesson-picker", "practiceLessons");
  renderPicker("#stats-picker", "statsLessons", loadStats);
}

// --- speech ---------------------------------------------------------------

let player = null;
function speak() {
  const cur = state.current;
  if (!cur || !state.englishText) return;
  player?.pause();
  player = new Audio(`/api/audio/${cur.word_id}`);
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

$("#stop").addEventListener("click", () => {
  player?.pause();
  $("#quiz").classList.add("hidden");
  $("#setup").classList.remove("hidden");
});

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
    $("#stop").click();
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
  const [title, prefix] = FEEDBACK[r.result];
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
        el("button", { onclick: () => showWords(l) }, "Ansehen"),
        el("button", {
          class: "danger",
          onclick: async () => {
            if (!confirm(`Lektion „${l.name}“ mit allen Lernständen löschen?`)) return;
            await api(`/api/lessons/${l.id}`, { method: "DELETE" });
            $("#word-card").classList.add("hidden");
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
            player = new Audio(`/api/audio/${w.id}`);
            player.play().catch(() => browserSpeak(w.en));
          },
        }, "🔊")),
        el("td", {}, w.en),
        el("td", {}, w.de),
      ),
    ),
  );
  $("#word-card").classList.remove("hidden");
  $("#word-card").scrollIntoView({ behavior: "smooth" });
}

$("#upload-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const out = $("#upload-msg");
  const fd = new FormData();
  fd.append("file", $("#file").files[0]);
  fd.append("name", $("#lesson-name").value);
  fd.append("order", $("input[name=order]:checked").value);
  msg(out, "Lade hoch …");
  try {
    const r = await api("/api/lessons", { method: "POST", body: fd });
    let text = r.updated
      ? `„${r.name}“ aktualisiert: ${r.added} neu, ${r.kept} unverändert, ${r.removed} entfernt.`
      : `„${r.name}“ angelegt mit ${r.added} Vokabeln.`;
    if (r.skipped) text += ` ${r.skipped} Zeile(n) übersprungen (leer oder doppelt).`;
    msg(out, text, "ok");
    e.target.reset();
    loadLessons();
  } catch (err) {
    msg(out, err.message, "error");
  }
});

// --- stats view -----------------------------------------------------------

const stars = (b) => (b ? "★".repeat(b) + "☆".repeat(5 - b) : "–");

async function loadStats() {
  if (!state.lessons.length) await refreshLessons();
  const ids = selectedLessons("#stats-picker");
  const body = $("#stats-table tbody");
  if (!state.learner || !ids.length) {
    return body.replaceChildren(el("tr", {}, el("td", { colspan: 7 }, "Lektion(en) auswählen.")));
  }
  const rows = await api(`/api/stats?learner=${state.learner}&lessons=${ids.join(",")}`);
  body.replaceChildren(
    ...rows.map((r) =>
      el(
        "tr",
        { class: r.wrong ? "has-wrong" : "" },
        el("td", {}, r.en),
        el("td", {}, r.de),
        el("td", { class: "stars" }, stars(r.box_de_en)),
        el("td", { class: "stars" }, stars(r.box_en_de)),
        el("td", {}, r.correct),
        el("td", {}, r.almost),
        el("td", {}, r.wrong),
      ),
    ),
  );
}

// --- start ----------------------------------------------------------------

(async () => {
  await loadLearners();
  await refreshLessons();
})();
