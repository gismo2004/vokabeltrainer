# Vokabeltrainer

Kleine Web-App zum Vokabellernen Englisch ↔ Deutsch.

- Vokabellisten als Excel (.xlsx) oder CSV hochladen, vor dem Speichern mit Rechtschreibprüfung
  (Hunspell: en_GB/en_US, de_AT/de_DE) und Editor; Lektionen später bearbeiten
- Abfrage Deutsch → Englisch, Englisch → Deutsch oder zufällig
- Lernkartei (5 Stufen): falsche Wörter kommen öfter dran
- Toleranz: mehrere richtige Antworten (`|` oder ` / `), optionale Teile in Klammern,
  „to“ vor englischen Verben optional; kleine Tippfehler und falsche Groß-/Kleinschreibung
  zählen als „fast richtig“
- Englische Aussprache über [Kokoro](https://github.com/remsky/Kokoro-FastAPI) (selbst gehostet),
  einmal pro Wort erzeugt (im Trägersatz gesprochen und herausgeschnitten) und zwischengespeichert; ohne TTS-Dienst liest der Browser vor
- Mehrere Lernende, Statistik pro Wort

## CSV-Format

```csv
Englisch;Deutsch
to go;gehen | fahren
(to) look forward to;sich freuen auf
the weather;das Wetter
```

Trennzeichen `;`, `,` oder Tab. Ohne Überschrift wird die Spaltenreihenfolge beim Hochladen gewählt.
Eine Datei mit dem Namen einer vorhandenen Lektion aktualisiert diese; der Lernstand
unveränderter Wörter bleibt erhalten.

## Betrieb

| Variable    | Standard  | Bedeutung                                          |
| ----------- | --------- | -------------------------------------------------- |
| `DATA_DIR`  | `/data`   | SQLite-Datenbank und Audio-Cache                   |
| `TTS_URL`   | leer      | OpenAI-kompatibler Sprachdienst, z. B. Kokoro-FastAPI |
| `TTS_VOICE` | `af_heart` | Stimme; die britischen (`bf_*`) sprechen Einzelwörter deutlich schlechter |
| `TTS_SPEED` | `1.0`     | Sprechtempo (langsamer erzeugt bei Kokoro Vorlaute wie „the“) |

Das Image läuft als UID 568 auf Port 8080 und verträgt ein schreibgeschütztes Root-Dateisystem.
Es gibt keine Anmeldung: nur im Heimnetz betreiben.

## Entwicklung

```sh
python -m venv .venv && .venv/bin/pip install -r requirements-dev.txt
.venv/bin/python -m pytest
DATA_DIR=./data .venv/bin/uvicorn app.main:app --reload --port 8080
```
