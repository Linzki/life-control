# Tagesplaner – Mitteilungen (Cloudflare Worker)

Ein kleiner, kostenloser Worker, der Web-Push-Mitteilungen (VAPID, WebCrypto) an ein iPhone schickt.
Die App schickt ihm bei jeder Planänderung den Tagesplan. Ein Cron-Trigger prüft jede Minute (`* * * * *`),
was fällig ist, und rechnet dabei selbst von UTC auf Europe/Rome um.

Dieser Ordner enthält keine persönlichen Daten. Die Daten liegen später im KV-Speicher des eigenen Cloudflare-Kontos.

## Schnell (mit Wrangler)

1. `npx wrangler login`
2. `npx wrangler kv namespace create KV` und die ausgegebene `id` in `wrangler.toml` eintragen.
3. `npx wrangler deploy`

## Ohne Programme (nur Browser)

Siehe die ausführliche Anleitung in Deutsch: Worker `tagesplaner-push` anlegen, `worker.js` einfügen,
KV-Namespace mit dem Variablennamen `KV` verbinden, Cron `* * * * *` eintragen.

## Endpunkte

| Pfad | Zweck |
|---|---|
| `GET /` | Status |
| `GET /vapid` | öffentlicher VAPID-Schlüssel (wird beim ersten Aufruf erzeugt) |
| `POST /subscribe` | Push-Abo speichern |
| `POST /plan` | Tagesplan aktualisieren |
| `POST /test` | Test-Mitteilung senden |
| `POST /unsubscribe` | Abo löschen |

## Free-Plan-Grenzen

- 1 Cron-Trigger (erlaubt sind 5).
- Pro Minute 1 KV-Lesezugriff, also etwa 1.440 am Tag (Grenze: 100.000).
- KV-Schreibzugriffe nur bei Planänderung oder Versand, deutlich unter 1.000 am Tag.
- Rechenzeit pro Aufruf: etwa 1–2 ms lokal gemessen (Grenze: 10 ms).

## Datenschutz

Die Namen der Aufgaben liegen im eigenen KV-Speicher und gehen verschlüsselt über Apples Push-Dienst ans Gerät.
Das Abo dient als Passwort für `/plan`, `/test` und `/unsubscribe`.
