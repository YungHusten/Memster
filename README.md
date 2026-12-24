# Memster

Meme-Partyspiel fürs Handy: Ein Bild, jeder legt verdeckt seinen besten Spruch,
der Richter kürt den Sieger. Multiplayer per Raumcode im Browser, keine Installation.

## Dateien
- `server.js` – Server (liefert die Seite aus, hält die Räume per WebSocket)
- `index.html` – die komplette Spieloberfläche
- `cards.js` – Textkarten (familientauglich / ab 18), eine Zeile = eine Karte
- `package.json` – Abhängigkeit `ws`

## Auf Render hosten (wie Litster_online)
1. Neues GitHub-Repo anlegen (z. B. `Memster`) und die Dateien über die Website hochladen.
2. Render → New → Web Service → Repo auswählen.
3. Build Command: `npm install` · Start Command: `npm start` · Instance: Free.
4. Die Render-URL am Handy öffnen, Raum erstellen, Link teilen.

Hinweis: Im Free-Tarif schläft der Server nach 15 Minuten ohne Besucher ein.
Der erste Aufruf dauert dann rund eine Minute, laufende Räume gehen dabei verloren.

## Lokal testen
`npm install && npm start`, dann http://localhost:3000

## Bilder
Der Gastgeber lädt in der Lobby Bilder nach: Vorlagen von Imgflip (ca. 100) und
Beiträge aus beliebigen Subreddits (bis 600 pro Klick, mehrfach möglich, max. 3000 pro Raum).
Die Bilder werden nur verlinkt, nicht gespeichert.
