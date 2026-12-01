# Fantacalcio Intelligence

Piattaforma web in italiano per la strategia del Fantacalcio Serie A Classic. L'applicazione è un progetto autonomo: non modifica né dipende dal repository FANTA-CASTRONUOVO.

## Architettura

- `src/server`: backend Node.js/Express e processi persistenti.
- `src/server/db`: persistenza SQLite locale con schema relazionale; una futura migrazione PostgreSQL richiede un adapter per dialetto SQL, identity e transazioni.
- `src/server/migrations`: schema versionato e applicato all'avvio.
- `src/client`: interfaccia React/Vite in italiano.
- `test`: test del backend e dei flussi di dominio.

Il backend è l'autorità per acquisizione dati, ricalcoli e pianificazione. La chiusura del browser non interrompe i processi; il deployment dovrà mantenere attivo il servizio backend (o un process manager/scheduler esterno) e monitorarne la salute. Non sono previste scadenze artificiali per i dati.

## Fonti e aggiornamenti

Non sono configurate fonti esterne finché non ne sono verificati licenza e permessi d'uso automatizzato. Non vengono effettuati scraping o reverse engineering. In assenza di una fonte autorizzata, sono previsti import CSV e inserimento manuale, con provenienza, timestamp, cronologia delle modifiche e stato di aggiornamento visibili. Un controllo schedulato è registrato come tale solo dopo aver effettivamente verificato la fonte.

## Avvio locale

Richiede Node.js 20 o superiore.

```sh
npm install
npm test
npm run dev
```

Per la produzione, compilare la UI con `npm run build` e avviare `npm start`. Il percorso del database è configurabile tramite `DATABASE_PATH`; in sua assenza viene usato `.data/fantacalcio.sqlite`. In produzione il server si associa a `0.0.0.0` e rifiuta l'avvio senza `API_ACCESS_TOKEN`; tutte le rotte `/api` richiedono `Authorization: Bearer ...`, mentre `/healthz` resta disponibile per l'health check. Il token è un segreto del backend, non una variabile `VITE_*`; la UI lo richiede al collegamento e lo conserva solo in `sessionStorage`.

`Dockerfile` e `render.yaml` preparano un backend Node su Render con volume persistente SQLite, singola istanza per lo scheduler, endpoint health e token obbligatorio. Il Blueprint non crea né distribuisce servizi automaticamente; il piano con disco persistente può comportare costi e richiede una decisione esplicita dell'utente durante il deploy. Render deve ricevere `API_ACCESS_TOKEN` come segreto. Questo mantiene il database SQLite e le migrazioni già usate dal progetto; l'accesso dati è sincrono e PostgreSQL non è attualmente supportato. La migrazione a PostgreSQL richiede un adapter asincrono e una procedura dati dedicata, non una semplice sostituzione di `DATABASE_PATH`.

Il workflow `.github/workflows/deploy-pages.yml` compila e pubblica il solo frontend statico su GitHub Pages. La UI usa il prefisso corretto `/fantacalcio-intelligence/`; senza backend raggiungibile mostra uno stato esplicito, non dati simulati. Dopo aver distribuito il backend, impostare la variabile Actions `VITE_API_BASE_URL` con il suo URL e `FRONTEND_ORIGIN=https://nexsiteyro.github.io` nell'ambiente backend. Inserire poi nel sito il token configurato sul servizio. CORS consente solo l'origine configurata. GitHub Pages non esegue Node/Express, SQLite o lo scheduler.

Se il backend non è configurato o non è raggiungibile, la UI offre una modalità manuale locale: importa CSV, confronta giocatori, salva rose Classic ed esegue backtest sui dati importati. Il salvataggio usa lo storage del browser corrente e non aggiorna fonti in automatico. Nella sezione Importazioni sono disponibili un'esportazione CSV compatibile con l'API backend e un backup JSON completo che include rose e configurazioni locali. Scaricare e conservare una copia prima di cambiare dispositivo o browser.

Il backend avvia lo scheduler insieme al server, esegue un controllo iniziale e poi controlla i feed ogni 30 secondi. Solo feed abilitati collegati a provider esplicitamente autorizzati possono essere interrogati; in questo repository non è configurato alcun feed o connettore remoto. Un feed senza connettore non viene presentato come controllato. Gli errori sono registrati, l'ultimo dato valido resta invariato e i tentativi falliti usano backoff. La pianificazione in-process richiede che `npm start` rimanga attivo sotto un process manager; non dipende dal browser.

Un adapter scheduler deve attestare `sourceChecked: true`, un `checkedAt` non futuro, un riferimento alla revisione della fonte e un array `records` (ammesso vuoto). Ogni record segue lo schema CSV esistente in camelCase (`season`, `fullName`, `role`, `clubName`, `factType`, `factValue`, `observedAt`, `confidence`, `sourceReference`). Per mantenere l'idempotenza tra revisioni della fonte, ogni adapter dovrebbe fornire un riferimento stabile per record; in sua assenza si usa un namespace stabile provider/feed, distinto dal riferimento di revisione salvato nel log del controllo. I record vengono validati e importati transazionalmente con il provider autorizzato; `records_seen` e `records_changed` derivano dai fatti ricevuti e dai fatti realmente creati/aggiornati, non dai conteggi dichiarati dall'adapter. Un adapter non disponibile o un record non valido lascia i dati precedenti invariati e il feed in stato degradato. Gli endpoint di analisi leggono i fatti persistiti, quindi gli indicatori vengono ricalcolati sulle nuove osservazioni senza snapshot predittivi separati.

## Importazione manuale

`GET /api/imports/template.csv` restituisce le intestazioni supportate e `POST /api/imports/csv` accetta `{ "filename": "...", "csv": "..." }`. Il CSV contiene una riga per fatto osservato e richiede stagione, giocatore, ruolo (`P`, `D`, `C`, `A`), club, tipo dato, valore e timestamp ISO 8601. I tipi ammessi comprendono statistiche, disponibilità, probabili/formazioni ufficiali, percentuali fonte, risultati e fantavoti. `confidence` e `source_reference` sono facoltativi. Ogni importazione è marcata come manuale e idempotente per giocatore/tipo/data/riferimento; le modifiche sono conservate nella cronologia. I dati importati non attestano una fonte esterna o una previsione.

`GET /api/status` espone scheduler, cadenza, tentativi e controlli riusciti, salute e freschezza dei feed, conteggio giocatori per stagione e ultimo import. Il feed diventa stale dopo due cadenze senza un controllo riuscito; i record non vengono cancellati.

## Analisi, rose e backtest

- `GET /api/players?seasonId=...` restituisce stime e indicatori basati sui fantavoti importati. La stima è la media degli ultimi cinque fantavoti, corretta verso la media storica del ruolo con tre osservazioni equivalenti; l'IS combina il rango min-max nel ruolo (60%) e la copertura campionaria (40%). La copertura non è una probabilità calibrata di accuratezza. La variabilità usa la deviazione standard storica; sotto due osservazioni il rischio è non valutabile.
- Probabilità di titolarità, titolarità probabile e conferma ufficiale restano dati di fonte importati, con riferimento e timestamp separati. La probabilità stimata dal modello è sempre `null`: non c'è un modello di formazione addestrato o validato.
- `POST /api/players/compare` confronta da due a quattro giocatori dello stesso ruolo. L'indice IS è relativo a tutti i giocatori attivi del ruolo nella stagione.
- `POST /api/rosters` e `PUT /api/rosters/:id` salvano titolari, panchina ordinata, modulo, regole cambi (`same_role` oppure `any_role`) e `optimizationStrategy`. Il default `expected_points` mantiene l'ottimizzazione esistente; `risk_averse` ordina per punti attesi meno deviazione standard campionaria (peso 1) e richiede almeno due fantavoti per ogni giocatore selezionabile. È un criterio euristico trasparente, non una probabilità calibrata né una strategia validata dal backtest. `GET /api/rosters/:id/analysis` ottimizza le formazioni Classic ammesse e propone cambi solo quando i dati importati confermano indisponibilità o panchina. Giocatori senza stima o con rischio non misurabile sono segnalati; non viene restituito un XI ottimale se non è possibile coprire un modulo completo con dati.
- `POST /api/backtest` esegue un backtest walk-forward, con esclusione rigorosa di osservazioni allo stesso timestamp o successive al target. Riporta MAE/RMSE per media individuale, media ruolo e stima corretta per ruolo. L'accuratezza è dichiarata solo come metrica osservata sulla finestra e sul campione; il servizio non formula claim automatici.

Il suggerimento di valore richiede una quotazione importata (`market_price`): identifica solo il quartile superiore del rapporto fantapunti stimati/quotazione nel ruolo, tra i giocatori con entrambi i dati. Senza di essi è non valutabile. Non esiste un calendario/avversario importato: le stime non sono specifiche per una partita o giornata.
