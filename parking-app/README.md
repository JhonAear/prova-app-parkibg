## Parking Finder (MVP)

Prototipo web “zero build” (solo file statici) per:

- mappa (MapLibre via CDN)
- aggiunta parcheggi gratuiti (crowdsourcing)
- token (crediti) guadagnati con segnalazioni e spesi per sbloccare risultati

### Avvio

Apri `web/index.html` nel browser.

> Nota: per ora dati e token sono salvati in `localStorage` (solo sul tuo PC/browser).

### Funzionalità MVP

- Visualizza mappa e parcheggi già presenti
- Aggiungi un parcheggio (punto) con tipo e note
- Sistema token:
  - guadagni token quando aggiungi un parcheggio “nuovo”
  - spendi 1 token per sbloccare più risultati nella zona

### Prossimi step (quando avremo un package manager / backend)

- API + database (Postgres/PostGIS o SQLite in dev)
- verifica segnalazioni (2 conferme / moderazione)
- probabilità (heatmap) e “confermato live” per parcheggi in struttura/partner

