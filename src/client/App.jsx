import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import {
  analyzeLocalPlayers,
  analyzeLocalRoster,
  compareLocalPlayers,
  createLocalWorkspace,
  exportLocalCsv,
  getLocalRoster,
  getLocalSeasons,
  importLocalCsv,
  listLocalRosters,
  readLocalWorkspace,
  runLocalBacktest,
  saveLocalRoster,
  writeLocalWorkspace,
} from './local-workspace.js';

const BacktestChart = lazy(() => import('./BacktestChart.jsx'));
const API_BASE_URL = (import.meta.env.VITE_API_BASE_URL ?? '').replace(/\/+$/, '');
const API_TOKEN_KEY = 'fantacalcio-intelligence.api-token';

const TABS = [
  { id: 'overview', label: 'Panoramica' },
  { id: 'players', label: 'Giocatori' },
  { id: 'roster', label: 'Rosa e formazione' },
  { id: 'backtest', label: 'Backtest' },
  { id: 'imports', label: 'Importazioni' },
];
const ROLE_NAMES = { P: 'Portiere', D: 'Difensore', C: 'Centrocampista', A: 'Attaccante' };
const FORMATIONS = ['3-4-3', '3-5-2', '4-3-3', '4-4-2', '4-5-1', '5-3-2', '5-4-1'];
const CSV_TEMPLATE = 'season,full_name,role,club_name,fact_type,fact_value,observed_at,confidence,source_reference\n';

function localModeStatus(workspace) {
  return {
    generatedAt: new Date().toISOString(),
    feedSummary: { authorized: 0, total: 0, stale: 0, enabled: 0 },
    feeds: [],
    scheduler: { running: false, lastTickAt: null, lastError: null },
    latestImport: workspace.latestImport,
  };
}

async function request(path, options) {
  const token = readApiToken();
  const response = await fetch(`${API_BASE_URL}${path}`, {
    ...options,
    headers: {
      ...(options?.body ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...options?.headers,
    },
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(result.error ?? `Richiesta non riuscita (${response.status}).`);
    error.status = response.status;
    throw error;
  }
  return result;
}

function readApiToken() {
  try {
    return window.sessionStorage.getItem(API_TOKEN_KEY) ?? '';
  } catch {
    return '';
  }
}

function writeApiToken(token) {
  try {
    window.sessionStorage.setItem(API_TOKEN_KEY, token);
  } catch {
    throw new Error('Il browser non consente di conservare il token per questa sessione.');
  }
}

function downloadTextFile(filename, contents, type) {
  const url = URL.createObjectURL(new Blob([contents], { type }));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 0);
}

function formatDate(value) {
  if (!value) return 'Non disponibile';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'Non disponibile';
  return new Intl.DateTimeFormat('it-IT', { dateStyle: 'short', timeStyle: 'short' }).format(date);
}

function displayNumber(value, digits = 2) {
  return value === null || value === undefined || !Number.isFinite(Number(value))
    ? '—'
    : Number(value).toLocaleString('it-IT', { maximumFractionDigits: digits });
}

function statusLabel(status) {
  const labels = {
    healthy: 'Operativo',
    degraded: 'Degradato',
    stale: 'Dati non aggiornati',
    disabled: 'Disabilitato',
    not_configured: 'Non configurato',
    authorized: 'Autorizzato',
    manual_only: 'Solo manuale',
    unverified: 'Permesso da verificare',
    failed: 'Errore',
    succeeded: 'Completato',
  };
  return labels[status] ?? status ?? 'Non disponibile';
}

function recommendationLabel(status) {
  const labels = {
    profilo_stabile: 'Profilo stabile',
    cautela: 'Cautela',
    dati_insufficienti: 'Dati insufficienti',
    rischio_da_valutare: 'Rischio da valutare',
    non_valutabile: 'Non valutabile',
    rapporto_calcolabile: 'Rapporto calcolabile',
    candidato_value_bet: 'Candidato valore',
    candidato_must_start: 'Candidato da schierare',
    non_confermato: 'Non confermato',
    non_consigliato: 'Non consigliato',
    evitare: 'Evitare',
    nessun_segnale_per_evitare: 'Nessun segnale per evitare',
  };
  return labels[status] ?? status.replaceAll('_', ' ');
}

function useSeasonId(seasons) {
  const [seasonId, setSeasonId] = useState('');
  useEffect(() => {
    if (!seasonId && seasons.length) setSeasonId(String(seasons[0].id));
  }, [seasonId, seasons]);
  return [seasonId, setSeasonId];
}

export default function App() {
  const [tab, setTab] = useState('overview');
  const [status, setStatus] = useState(null);
  const [localMode, setLocalMode] = useState(false);
  const [localData, setLocalData] = useState(createLocalWorkspace);
  const [localStorageError, setLocalStorageError] = useState('');
  const [backendTokenRequired, setBackendTokenRequired] = useState(false);
  const [apiTokenDraft, setApiTokenDraft] = useState('');
  const [seasons, setSeasons] = useState([]);
  const [seasonId, setSeasonId] = useSeasonId(seasons);
  const [players, setPlayers] = useState([]);
  const [rosters, setRosters] = useState([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [selectedPlayerIds, setSelectedPlayerIds] = useState([]);
  const [comparison, setComparison] = useState(null);
  const [rosterId, setRosterId] = useState('');
  const [rosterAnalysis, setRosterAnalysis] = useState(null);
  const [rosterForm, setRosterForm] = useState({
    teamName: '',
    formation: '3-4-3',
    substitutionPolicy: 'same_role',
    maxSubstitutions: 3,
    optimizationStrategy: 'expected_points',
    assignments: {},
  });
  const [csvText, setCsvText] = useState('');
  const [filename, setFilename] = useState('import.csv');
  const [backtestWindow, setBacktestWindow] = useState({ from: '', through: '' });
  const [backtest, setBacktest] = useState(null);

  async function loadOverview() {
    const [statusData, seasonData, rosterData] = await Promise.all([
      request('/api/status'),
      request('/api/seasons'),
      request('/api/rosters'),
    ]);
    setStatus(statusData);
    setSeasons(seasonData.seasons);
    setRosters(rosterData.rosters);
  }

  function commitLocalData(workspace) {
    if (localStorageError) throw new Error(`Salvataggio locale bloccato: ${localStorageError}`);
    writeLocalWorkspace(workspace);
    setLocalData(workspace);
    setStatus(localModeStatus(workspace));
    setSeasons(getLocalSeasons(workspace));
    setRosters(listLocalRosters(workspace));
  }

  useEffect(() => {
    loadOverview()
      .catch((cause) => {
        setBackendTokenRequired(cause.status === 401);
        let workspace = createLocalWorkspace();
        try {
          workspace = readLocalWorkspace();
        } catch (cause) {
          setLocalStorageError(cause.message);
          setError(cause.message);
        }
        setLocalMode(true);
        setLocalData(workspace);
        setStatus(localModeStatus(workspace));
        setSeasons(getLocalSeasons(workspace));
        setRosters(listLocalRosters(workspace));
      })
      .finally(() => setLoading(false));
  }, []);

  async function connectBackend(event) {
    event.preventDefault();
    if (!apiTokenDraft.trim()) {
      setError('Inserisci il token API configurato sul backend.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      writeApiToken(apiTokenDraft.trim());
      await loadOverview();
      setLocalMode(false);
      setBackendTokenRequired(false);
      setNotice('Backend collegato per questa sessione.');
    } catch (cause) {
      setBackendTokenRequired(cause.status === 401);
      setError(cause.message);
    } finally {
      setBusy(false);
    }
  }

  function exportBrowserData() {
    try {
      const date = new Date().toISOString().slice(0, 10);
      downloadTextFile(`fantacalcio-dati-locali-${date}.csv`, exportLocalCsv(localData), 'text/csv;charset=utf-8');
      setNotice('Esportazione CSV pronta: importala nel backend usando lo stesso formato supportato.');
    } catch (cause) {
      setError(cause.message);
    }
  }

  function backupBrowserData() {
    try {
      const date = new Date().toISOString().slice(0, 10);
      downloadTextFile(
        `fantacalcio-backup-locale-${date}.json`,
        JSON.stringify(localData, null, 2),
        'application/json;charset=utf-8',
      );
      setNotice('Backup completo del workspace locale scaricato.');
    } catch (cause) {
      setError(cause.message);
    }
  }

  useEffect(() => {
    if (!seasonId) {
      setPlayers([]);
      return;
    }
    if (localMode) {
      try {
        setPlayers(analyzeLocalPlayers(localData, Number(seasonId)));
      } catch (cause) {
        setError(cause.message);
      }
      return;
    }
    request(`/api/players?seasonId=${encodeURIComponent(seasonId)}`)
      .then((data) => setPlayers(data.players))
      .catch((cause) => setError(cause.message));
  }, [seasonId, localMode, localData]);

  useEffect(() => {
    setSelectedPlayerIds([]);
    setComparison(null);
    setRosterId('');
    setRosterAnalysis(null);
    setRosterForm({
      teamName: '',
      formation: '3-4-3',
      substitutionPolicy: 'same_role',
      maxSubstitutions: 3,
      optimizationStrategy: 'expected_points',
      assignments: {},
    });
  }, [seasonId]);

  const season = seasons.find((item) => String(item.id) === seasonId);
  const chosenRole = selectedPlayerIds.length
    ? players.find((player) => player.id === selectedPlayerIds[0])?.role
    : null;

  async function refresh() {
    setError('');
    setBusy(true);
    try {
      if (localMode) {
        const workspace = readLocalWorkspace();
        setLocalData(workspace);
        setStatus(localModeStatus(workspace));
        setSeasons(getLocalSeasons(workspace));
        setRosters(listLocalRosters(workspace));
        setNotice('Dati locali aggiornati. Non sono stati verificati feed remoti.');
        return;
      }
      await loadOverview();
      if (seasonId) {
        const data = await request(`/api/players?seasonId=${encodeURIComponent(seasonId)}`);
        setPlayers(data.players);
      }
      setNotice('Dati di stato aggiornati dal backend.');
    } catch (cause) {
      setError(cause.message);
    } finally {
      setBusy(false);
    }
  }

  function togglePlayer(player) {
    setError('');
    if (selectedPlayerIds.includes(player.id)) {
      setSelectedPlayerIds(selectedPlayerIds.filter((id) => id !== player.id));
      setComparison(null);
      return;
    }
    if (selectedPlayerIds.length >= 4) {
      setError('Il comparatore accetta al massimo quattro giocatori.');
      return;
    }
    const currentRole = selectedPlayerIds.length ? players.find((item) => item.id === selectedPlayerIds[0])?.role : null;
    if (currentRole && currentRole !== player.role) {
      setError('Seleziona giocatori dello stesso ruolo per confrontarli.');
      return;
    }
    setSelectedPlayerIds([...selectedPlayerIds, player.id]);
    setComparison(null);
  }

  async function compareSelected() {
    setBusy(true);
    setError('');
    try {
      if (localMode) {
        setComparison(compareLocalPlayers(players, selectedPlayerIds));
        return;
      }
      const data = await request('/api/players/compare', {
        method: 'POST',
        body: JSON.stringify({ seasonId: Number(seasonId), playerIds: selectedPlayerIds }),
      });
      setComparison(data);
    } catch (cause) {
      setError(cause.message);
    } finally {
      setBusy(false);
    }
  }

  async function selectRoster(id) {
    setRosterId(String(id));
    setRosterAnalysis(null);
    if (!id) {
      startNewRoster();
      return;
    }
    setBusy(true);
    setError('');
    try {
      if (localMode) {
        const data = getLocalRoster(localData, Number(id));
        const assignments = Object.fromEntries(data.players.map((player) => [
          player.playerId,
          { slotType: player.slotType, benchOrder: player.benchOrder ?? '' },
        ]));
        setRosterForm({
          teamName: data.teamName,
          formation: data.formation,
          substitutionPolicy: data.substitutionPolicy,
          maxSubstitutions: data.maxSubstitutions,
          optimizationStrategy: data.optimizationStrategy ?? 'expected_points',
          assignments,
        });
        setRosterAnalysis(analyzeLocalRoster(localData, Number(id)));
        return;
      }
      const data = await request(`/api/rosters/${id}`);
      const assignments = Object.fromEntries(data.players.map((player) => [
        player.playerId,
        { slotType: player.slotType, benchOrder: player.benchOrder ?? '' },
      ]));
      setRosterForm({
        teamName: data.teamName,
        formation: data.formation,
        substitutionPolicy: data.substitutionPolicy,
        maxSubstitutions: data.maxSubstitutions,
        optimizationStrategy: data.optimizationStrategy ?? 'expected_points',
        assignments,
      });
      const analysis = await request(`/api/rosters/${id}/analysis`);
      setRosterAnalysis(analysis);
    } catch (cause) {
      setError(cause.message);
    } finally {
      setBusy(false);
    }
  }

  function startNewRoster() {
    setRosterId('');
    setRosterAnalysis(null);
    setRosterForm({
      teamName: '',
      formation: '3-4-3',
      substitutionPolicy: 'same_role',
      maxSubstitutions: 3,
      optimizationStrategy: 'expected_points',
      assignments: {},
    });
    setError('');
    setNotice('');
  }

  function assignPlayer(playerId, slotType) {
    setRosterForm((current) => {
      const assignments = { ...current.assignments };
      if (slotType === 'none') {
        delete assignments[playerId];
      } else {
        const existingBenchCount = Object.values(assignments).filter((item) => item.slotType === 'bench').length;
        assignments[playerId] = {
          slotType,
          benchOrder: slotType === 'bench'
            ? assignments[playerId]?.benchOrder || existingBenchCount + 1
            : '',
        };
      }
      return { ...current, assignments };
    });
  }

  async function saveRosterForm(event) {
    event.preventDefault();
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const body = {
        seasonId: Number(seasonId),
        teamName: rosterForm.teamName,
        formation: rosterForm.formation,
        substitutionPolicy: rosterForm.substitutionPolicy,
        maxSubstitutions: Number(rosterForm.maxSubstitutions),
        optimizationStrategy: rosterForm.optimizationStrategy,
        players: Object.entries(rosterForm.assignments).map(([id, assignment]) => ({
          playerId: Number(id),
          slotType: assignment.slotType,
          ...(assignment.slotType === 'bench' ? { benchOrder: Number(assignment.benchOrder) } : {}),
        })),
      };
      if (localMode) {
        const saved = saveLocalRoster(localData, body, rosterId ? Number(rosterId) : null);
        commitLocalData(saved.workspace);
        setRosterId(String(saved.roster.id));
        setRosterForm((current) => ({
          ...current,
          assignments: Object.fromEntries(saved.roster.players.map((player) => [
            player.playerId,
            { slotType: player.slotType, benchOrder: player.benchOrder ?? '' },
          ])),
        }));
        setRosterAnalysis(analyzeLocalRoster(saved.workspace, saved.roster.id));
        setNotice('Rosa salvata in questo browser e analizzata sui dati importati.');
        return;
      }
      const saved = await request(rosterId ? `/api/rosters/${rosterId}` : '/api/rosters', {
        method: rosterId ? 'PUT' : 'POST',
        body: JSON.stringify(body),
      });
      setRosterId(String(saved.id));
      setRosterForm((current) => ({
        ...current,
        assignments: Object.fromEntries(saved.players.map((player) => [
          player.playerId,
          { slotType: player.slotType, benchOrder: player.benchOrder ?? '' },
        ])),
      }));
      const [analysis, rosterData] = await Promise.all([
        request(`/api/rosters/${saved.id}/analysis`),
        request('/api/rosters'),
      ]);
      setRosterAnalysis(analysis);
      setRosters(rosterData.rosters);
      setNotice('Rosa salvata. Analisi aggiornata sui dati disponibili.');
    } catch (cause) {
      setError(cause.message);
    } finally {
      setBusy(false);
    }
  }

  async function runBacktest(event) {
    event.preventDefault();
    setBusy(true);
    setError('');
    setBacktest(null);
    try {
      const body = {
        seasonId: Number(seasonId),
        ...(backtestWindow.from ? { from: new Date(`${backtestWindow.from}T00:00:00Z`).toISOString() } : {}),
        ...(backtestWindow.through ? { through: new Date(`${backtestWindow.through}T23:59:59Z`).toISOString() } : {}),
      };
      if (localMode) {
        setBacktest(runLocalBacktest(localData, Number(seasonId), body));
        return;
      }
      setBacktest(await request('/api/backtest', { method: 'POST', body: JSON.stringify(body) }));
    } catch (cause) {
      setError(cause.message);
    } finally {
      setBusy(false);
    }
  }

  async function importCsv(event) {
    event.preventDefault();
    setBusy(true);
    setError('');
    setNotice('');
    try {
      if (localMode) {
        if (localStorageError) throw new Error(`Salvataggio locale bloccato: ${localStorageError}`);
        const imported = importLocalCsv(localData, csvText, filename);
        commitLocalData(imported.workspace);
        setNotice(`Import locale completato: ${imported.result.playersCreated} nuovi giocatori, ${imported.result.factsCreated} nuovi dati, ${imported.result.factsUpdated} aggiornati. Dati salvati in questo browser.`);
        setCsvText('');
        return;
      }
      const result = await request('/api/imports/csv', {
        method: 'POST',
        body: JSON.stringify({ csv: csvText, filename }),
      });
      setNotice(`Import completato: ${result.playersCreated} nuovi giocatori, ${result.factsCreated} nuovi dati, ${result.factsUpdated} aggiornati.`);
      await loadOverview();
      setCsvText('');
      if (seasonId) {
        const data = await request(`/api/players?seasonId=${encodeURIComponent(seasonId)}`);
        setPlayers(data.players);
      }
    } catch (cause) {
      setError(cause.message);
      loadOverview().catch(() => {});
    } finally {
      setBusy(false);
    }
  }

  async function readCsvFile(event) {
    const file = event.target.files?.[0];
    if (!file) return;
    setFilename(file.name);
    setCsvText(await file.text());
  }

  const comparisonRows = comparison?.players ?? [];
  const selectedPlayerName = useMemo(() => new Map(players.map((player) => [player.id, player.fullName])), [players]);

  return (
    <div className="app-shell">
      <header className="topbar">
        <a className="brand" href="#overview" onClick={() => setTab('overview')} aria-label="Fantacalcio Intelligence - panoramica">
          <span className="brand-mark">FI</span>
          <span>
            <strong>Fantacalcio Intelligence</strong>
            <small>Strategia Serie A Classic</small>
          </span>
        </a>
        <div className="topbar-actions">
          <label className="season-select">
            <span>Stagione</span>
            <select value={seasonId} onChange={(event) => setSeasonId(event.target.value)} disabled={!seasons.length}>
              {seasons.length
                ? seasons.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)
                : <option value="">Nessuna stagione</option>}
            </select>
          </label>
          <button className="button button-quiet" onClick={refresh} disabled={busy}>
            {localMode ? 'Ricarica dati locali' : 'Aggiorna stato'}
          </button>
        </div>
      </header>

      <div className="layout">
        <aside className="sidebar" aria-label="Navigazione principale">
          <div className="sidebar-caption">AREA STRATEGICA</div>
          <nav>
            {TABS.map((item, index) => (
              <button
                className={`nav-item ${tab === item.id ? 'active' : ''}`}
                key={item.id}
                onClick={() => setTab(item.id)}
              >
                <span className="nav-number">0{index + 1}</span>
                <span>{item.label}</span>
              </button>
            ))}
          </nav>
          <div className="sidebar-note">
            <span className="status-dot" />
            <div>
              <strong>{localMode ? 'Modalità locale' : status?.scheduler.running ? 'Scheduler attivo' : 'Scheduler non attivo'}</strong>
              <small>{localMode ? 'Dati solo su questo browser' : 'Processo backend indipendente dal browser'}</small>
            </div>
          </div>
          <div className="sidebar-footer">FANTACALCIO INTELLIGENCE · {season?.name ?? 'DATI MANUALI'}</div>
        </aside>

        <main className="main-content">
          {localMode && (
            <div className="alert alert-warning" role="status">
              <div><strong>Modalità manuale su questo dispositivo.</strong> CSV, confronti, rose e backtest vengono salvati solo in questo browser. Non ci sono aggiornamenti automatici né sincronizzazione con altri dispositivi.</div>
              {backendTokenRequired && (
                <form className="backend-connect-form" onSubmit={connectBackend}>
                  <label className="field">
                    <span>Token di accesso backend</span>
                    <input
                      type="password"
                      autoComplete="current-password"
                      value={apiTokenDraft}
                      onChange={(event) => setApiTokenDraft(event.target.value)}
                    />
                  </label>
                  <button className="button button-secondary" disabled={busy}>Collega backend</button>
                </form>
              )}
            </div>
          )}
          {error && <div className="alert alert-error" role="alert">{error}<button onClick={() => setError('')}>Chiudi</button></div>}
          {notice && <div className="alert alert-success" role="status">{notice}<button onClick={() => setNotice('')}>Chiudi</button></div>}
          {loading && <div className="loading-panel">Connessione al backend in corso…</div>}
          {!loading && !status && <div className="empty-panel">Servizio dati non disponibile. Ricarica la pagina o configura il backend.</div>}
          {!loading && status && tab === 'overview' && (
            <Overview status={status} seasons={seasons} onImport={() => setTab('imports')} />
          )}
          {!loading && status && tab === 'players' && (
            <PlayersPage
              players={players}
              selectedIds={selectedPlayerIds}
              selectedNames={selectedPlayerName}
              comparison={comparison}
              compareDisabled={busy || selectedPlayerIds.length < 2}
              role={chosenRole}
              onToggle={togglePlayer}
              onCompare={compareSelected}
            />
          )}
          {!loading && status && tab === 'roster' && (
            <RosterPage
              players={players}
              rosters={rosters}
              rosterId={rosterId}
              form={rosterForm}
              analysis={rosterAnalysis}
              busy={busy}
              onNew={startNewRoster}
              onSelect={selectRoster}
              onForm={setRosterForm}
              onAssign={assignPlayer}
              onSave={saveRosterForm}
            />
          )}
          {!loading && status && tab === 'backtest' && (
            <BacktestPage
              window={backtestWindow}
              result={backtest}
              busy={busy}
              onWindow={setBacktestWindow}
              onRun={runBacktest}
            />
          )}
          {!loading && status && tab === 'imports' && (
            <ImportsPage
              csvText={csvText}
              filename={filename}
              lastImport={status.latestImport}
              busy={busy}
              localMode={localMode}
              onCsv={setCsvText}
              onFilename={setFilename}
              onFile={readCsvFile}
              onSubmit={importCsv}
              onExportCsv={exportBrowserData}
              onBackup={backupBrowserData}
              localFactCount={localData.facts.length}
              canExportLocalData={!localStorageError}
            />
          )}
          <footer className="content-footer">
            <span>I dati riflettono esclusivamente importazioni e fonti realmente registrate.</span>
            <span>Stagione: {season?.name ?? 'non selezionata'}</span>
          </footer>
        </main>
      </div>
    </div>
  );
}

function Overview({ status, seasons, onImport }) {
  const { feedSummary, scheduler } = status;
  return (
    <>
      <PageHeading
        eyebrow="CENTRO DI CONTROLLO"
        title="Strategia, dati, decisioni."
        description="Una vista trasparente su disponibilità dei dati, analisi e aggiornamenti. Nessun dato sportivo viene simulato."
      />
      <section className="metric-grid">
        <MetricCard label="Giocatori disponibili" value={seasons.reduce((total, item) => total + item.playerCount, 0)} detail="Nelle stagioni importate" />
        <MetricCard label="Feed autorizzati" value={`${feedSummary.authorized} / ${feedSummary.total}`} detail="Nessun provider implicito" />
        <MetricCard label="Feed stale" value={feedSummary.stale} detail="Oltre due cadenze senza controllo riuscito" tone={feedSummary.stale ? 'warning' : 'normal'} />
        <MetricCard label="Ultimo ciclo scheduler" value={formatDate(scheduler.lastTickAt)} detail={scheduler.running ? 'Processo backend attivo' : 'Processo non avviato'} />
      </section>
      <section className="panel source-policy">
        <div className="panel-heading">
          <div>
            <p className="eyebrow">FONTI E PERMESSI</p>
            <h2>Solo dati autorizzati o inseriti dall’utente</h2>
          </div>
          <span className="pill pill-neutral">{feedSummary.enabled} feed abilitati</span>
        </div>
        <p>
          Non è configurata alcuna API sportiva con permesso documentato. Il backend non esegue scraping
          e non dichiara aggiornamenti automatici senza aver interrogato una fonte.
        </p>
        <div className="policy-actions">
          <button className="button button-primary" onClick={onImport}>Importa dati CSV</button>
          <span>Scheduler: {scheduler.running ? 'attivo' : 'inattivo'} · Ultimo controllo: {formatDate(scheduler.lastTickAt)}</span>
        </div>
      </section>
      <section className="panel">
        <div className="panel-heading">
          <div><p className="eyebrow">MONITORAGGIO</p><h2>Stato dei feed</h2></div>
          <span className="muted">Ultimo aggiornamento vista {formatDate(status.generatedAt)}</span>
        </div>
        {status.feeds.length === 0 ? (
          <EmptyState title="Nessun feed configurato" text="Importa i dati manualmente o configura in futuro un provider con licenza documentata." />
        ) : (
          <div className="table-scroll">
            <table>
              <thead><tr><th>Feed</th><th>Provider</th><th>Stato</th><th>Ultimo tentativo</th><th>Ultimo controllo</th><th>Prossimo controllo</th><th>Errore</th></tr></thead>
              <tbody>
                {status.feeds.map((feed) => (
                  <tr key={feed.key}>
                    <td><strong>{feed.name}</strong><small>Ogni {feed.cadenceMinutes} min</small></td>
                    <td>{feed.provider}<small>{statusLabel(feed.authorizationStatus)}</small></td>
                    <td><span className={`pill pill-${feed.healthStatus}`}>{statusLabel(feed.healthStatus)}</span></td>
                    <td>{formatDate(feed.lastAttemptedAt)}</td>
                    <td>{formatDate(feed.lastCheckedAt)}</td>
                    <td>{formatDate(feed.nextCheckAt)}</td>
                    <td className="cell-error">{feed.lastError ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {scheduler.lastError && <p className="inline-error">Errore scheduler: {scheduler.lastError}</p>}
      </section>
      <section className="two-column">
        <section className="panel">
          <p className="eyebrow">STAGIONI</p>
          <h2>Archivio disponibile</h2>
          {seasons.length
            ? <div className="season-list">{seasons.map((item) => <div key={item.id}><strong>{item.name}</strong><span>{item.playerCount} giocatori</span></div>)}</div>
            : <EmptyState title="Archivio vuoto" text="Carica il primo file per creare una stagione e i relativi dati." />}
        </section>
        <section className="panel">
          <p className="eyebrow">PROSSIMO PASSO</p>
          <h2>Costruisci la base dati</h2>
          <p>Il comparatore, le stime e l’ottimizzatore sono basati solo sui dati effettivamente importati.</p>
          <p className="muted">Le stime non sono previsioni validate: il backtest temporale mostra gli errori rispetto a baseline semplici.</p>
          <button className="button button-secondary" onClick={onImport}>Apri importazione</button>
        </section>
      </section>
    </>
  );
}

function PlayersPage({ players, selectedIds, selectedNames, comparison, compareDisabled, role, onToggle, onCompare }) {
  return (
    <>
      <PageHeading
        eyebrow="ANALISI PER RUOLO"
        title="Confronta prima di schierare."
        description="Seleziona da due a quattro giocatori dello stesso ruolo. IS e copertura del campione sono indicatori descrittivi, non probabilità di successo."
      />
      <section className="panel">
        <div className="panel-heading">
          <div><p className="eyebrow">ROSA DISPONIBILE</p><h2>{players.length} giocatori con dati importati</h2></div>
          <button className="button button-primary" disabled={compareDisabled} onClick={onCompare}>Confronta selezionati ({selectedIds.length})</button>
        </div>
        {!players.length ? (
          <EmptyState title="Nessun giocatore nella stagione" text="Importa un CSV con stagione, giocatore, ruolo e fatti osservati per iniziare." />
        ) : (
          <div className="table-scroll">
            <table>
              <thead><tr><th>Confronto</th><th>Giocatore</th><th>Ruolo</th><th>Fantapunti attesi</th><th>IS</th><th>Copertura</th><th>Rischio</th><th>Probabilità fonte</th><th>Ultima osservazione</th></tr></thead>
              <tbody>
                {players.map((player) => (
                  <tr key={player.id}>
                    <td><input
                      type="checkbox"
                      checked={selectedIds.includes(player.id)}
                      onChange={() => onToggle(player)}
                      aria-label={`Seleziona ${player.fullName} per il confronto`}
                    /></td>
                    <td><strong>{player.fullName}</strong><small>{player.clubName ?? 'Club non importato'}</small></td>
                    <td>{ROLE_NAMES[player.role]}</td>
                    <td>{displayNumber(player.expectedPoints.value)}<small>{player.expectedPoints.sampleSize} fantavoti · stima storica</small></td>
                    <td>{displayNumber(player.IS, 0)}</td>
                    <td>{player.confidence.coverage}%<small>campione, non accuratezza</small></td>
                    <td><span className="pill pill-neutral">{player.risk.level}</span></td>
                    <td>
                      {player.sourceLineup.probability === null ? '—' : `${displayNumber(player.sourceLineup.probability * 100, 0)}%`}
                      <small>Probabile: {player.sourceLineup.probableStarting === null ? 'n/d' : player.sourceLineup.probableStarting ? 'sì' : 'no'}</small>
                      <small>Ufficiale: {player.sourceLineup.officialStarting === null ? 'n/d' : player.sourceLineup.officialStarting ? 'sì' : 'no'} · {player.sourceLineup.origin ?? 'fonte n/d'}</small>
                    </td>
                    <td>{formatDate(player.evidence.latestObservationAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      {selectedIds.length > 0 && (
        <div className="selection-bar">
          <strong>Selezionati: </strong>{selectedIds.map((id) => selectedNames.get(id)).filter(Boolean).join(' · ')}
          {role && <span>{ROLE_NAMES[role]}</span>}
        </div>
      )}
      {comparison && (
        <section className="panel comparison-panel">
          <div className="panel-heading">
            <div><p className="eyebrow">COMPARATORE</p><h2>Ruolo: {ROLE_NAMES[comparison.role]}</h2></div>
            <span className="muted">Analisi al {formatDate(comparison.asOf)}</span>
          </div>
          <p className="method-note">{comparison.method}</p>
          <div className="comparison-grid">
            {comparisonRows.map((player, index) => (
              <article className={`compare-card ${index === 0 ? 'compare-card-leading' : ''}`} key={player.id}>
                <div className="compare-rank">0{index + 1}</div>
                <p className="eyebrow">{ROLE_NAMES[player.role]} · {player.clubName ?? 'club n/d'}</p>
                <h3>{player.fullName}</h3>
                <div className="compare-score"><strong>{displayNumber(player.expectedPoints.value)}</strong><span>fantapunti attesi</span></div>
                <div className="compare-details">
                  <span><b>IS</b>{displayNumber(player.IS, 0)}</span>
                  <span><b>Copertura</b>{player.confidence.coverage}%</span>
                  <span><b>Variabilità</b>{player.risk.standardDeviation ?? 'n/d'}</span>
                  <span><b>Campione</b>{player.expectedPoints.sampleSize} gare</span>
                </div>
                <div className="recommendation-stack">
                  <Recommendation label="Sicurezza" item={player.recommendations.safety} />
                  <Recommendation label="Valore" item={player.recommendations.valueBet} />
                  <Recommendation label="Da schierare" item={player.recommendations.mustStart} />
                  <Recommendation label="Da evitare" item={player.recommendations.avoid} />
                </div>
                <p className="source-note">
                  Probabilità titolarità fonte: {player.sourceLineup.probability === null ? 'non disponibile' : `${displayNumber(player.sourceLineup.probability * 100, 0)}%`}
                  {' · '}probabile: {player.sourceLineup.probableStarting === null ? 'non importato' : player.sourceLineup.probableStarting ? 'sì' : 'no'}
                  {' · '}ufficiale: {player.sourceLineup.officialStarting === null ? 'non importato' : player.sourceLineup.officialStarting ? 'sì' : 'no'}
                  {' · '}probabilità stimata dal modello: non disponibile
                </p>
              </article>
            ))}
          </div>
        </section>
      )}
    </>
  );
}

function RosterPage({ players, rosters, rosterId, form, analysis, busy, onNew, onSelect, onForm, onAssign, onSave }) {
  const starterCount = Object.values(form.assignments).filter((item) => item.slotType === 'starter').length;
  const bench = players.filter((player) => form.assignments[player.id]?.slotType === 'bench')
    .sort((left, right) => Number(form.assignments[left.id].benchOrder) - Number(form.assignments[right.id].benchOrder));
  return (
    <>
      <PageHeading
        eyebrow="ROSA CLASSIC"
        title="La formazione, con le sue regole."
        description="Salva titolari e panchina, scegli il modulo e definisci i cambi. L’ottimizzazione si basa solo su stime supportate dai dati importati."
      />
      <section className="panel roster-toolbar">
        <label className="field">
          <span>Apri una rosa salvata</span>
          <select value={rosterId} onChange={(event) => onSelect(event.target.value)}>
            <option value="">Nuova rosa</option>
            {rosters.map((roster) => <option key={roster.id} value={roster.id}>{roster.teamName} · {roster.formation}</option>)}
          </select>
        </label>
        <button className="button button-secondary" onClick={onNew}>Crea nuova rosa</button>
      </section>
      <form className="panel" onSubmit={onSave}>
        <div className="panel-heading"><div><p className="eyebrow">IMPOSTAZIONI</p><h2>{form.teamName || 'Rosa senza nome'}</h2></div></div>
        <div className="roster-settings">
          <label className="field"><span>Nome squadra</span><input value={form.teamName} maxLength="100" onChange={(event) => onForm((current) => ({ ...current, teamName: event.target.value }))} required /></label>
          <label className="field"><span>Modulo</span><select value={form.formation} onChange={(event) => onForm((current) => ({ ...current, formation: event.target.value }))}>{FORMATIONS.map((formation) => <option key={formation}>{formation}</option>)}</select></label>
          <label className="field"><span>Regola sostituzioni</span><select value={form.substitutionPolicy} onChange={(event) => onForm((current) => ({ ...current, substitutionPolicy: event.target.value }))}><option value="same_role">Solo stesso ruolo</option><option value="any_role">Qualsiasi ruolo, se il modulo resta valido</option></select></label>
          <label className="field"><span>Massimo cambi</span><input type="number" min="0" max="11" value={form.maxSubstitutions} onChange={(event) => onForm((current) => ({ ...current, maxSubstitutions: event.target.value }))} /></label>
          <label className="field"><span>Obiettivo formazione</span><select value={form.optimizationStrategy} onChange={(event) => onForm((current) => ({ ...current, optimizationStrategy: event.target.value }))}><option value="expected_points">Massimizza punti attesi</option><option value="risk_averse">Modalità prudente</option></select></label>
        </div>
        <div className="panel-heading roster-list-heading">
          <div><p className="eyebrow">GIOCATORI</p><h2>Assegna titolari e riserve</h2></div>
          <span className={`pill ${starterCount === 11 ? 'pill-healthy' : 'pill-neutral'}`}>{starterCount} / 11 titolari</span>
        </div>
        {!players.length ? <EmptyState title="Rosa vuota" text="Importa i giocatori prima di creare la formazione." /> : (
          <div className="table-scroll">
            <table>
              <thead><tr><th>Giocatore</th><th>Ruolo</th><th>Fantapunti</th><th>Disponibilità</th><th>Assegnazione</th><th>Ordine panchina</th></tr></thead>
              <tbody>
                {players.map((player) => {
                  const assignment = form.assignments[player.id];
                  return (
                    <tr key={player.id}>
                      <td><strong>{player.fullName}</strong><small>{player.clubName ?? 'Club non importato'}</small></td>
                      <td>{ROLE_NAMES[player.role]}</td>
                      <td>{displayNumber(player.expectedPoints.value)}<small>{player.expectedPoints.sampleSize} dati</small></td>
                      <td>{player.availability?.value ?? 'Non importata'}</td>
                      <td>
                        <select value={assignment?.slotType ?? 'none'} onChange={(event) => onAssign(player.id, event.target.value)} aria-label={`Assegnazione di ${player.fullName}`}>
                          <option value="none">Fuori rosa</option><option value="starter">Titolare</option><option value="bench">Riserva</option>
                        </select>
                      </td>
                      <td>
                        {assignment?.slotType === 'bench'
                          ? <input className="bench-order" type="number" min="1" max="29" value={assignment.benchOrder} onChange={(event) => onForm((current) => ({
                            ...current,
                            assignments: { ...current.assignments, [player.id]: { ...assignment, benchOrder: event.target.value } },
                          }))} aria-label={`Ordine in panchina per ${player.fullName}`} />
                          : '—'}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {bench.length > 0 && <p className="method-note">Ordine panchina: {bench.map((player) => `${form.assignments[player.id].benchOrder}. ${player.fullName}`).join(' · ')}</p>}
        <div className="form-actions"><span>{players.length} giocatori importati nella stagione selezionata</span><button className="button button-primary" type="submit" disabled={busy}>Salva rosa e analizza</button></div>
      </form>
      {analysis && (
        <>
          <section className="metric-grid">
            <MetricCard label="XI attuale" value={analysis.currentLineup.completeEstimate ? displayNumber(analysis.currentLineup.expectedPoints) : 'Parziale'} detail={analysis.currentLineup.completeEstimate ? 'Somma delle stime storiche' : 'Mancano stime per uno o più titolari'} />
            <MetricCard
              label="XI ottimale"
              value={analysis.optimalLineup.status === 'insufficient_data' ? 'Non calcolabile' : analysis.optimalLineup.formation}
              detail={analysis.optimalLineup.status === 'insufficient_data'
                ? analysis.optimalLineup.caveat
                : analysis.optimalLineup.strategy === 'risk_averse'
                  ? `Punteggio prudenziale ${displayNumber(analysis.optimalLineup.riskAdjustedPoints)}: ${displayNumber(analysis.optimalLineup.expectedPoints)} attesi meno ${displayNumber(analysis.optimalLineup.riskPenalty)} di rischio`
                  : `${displayNumber(analysis.optimalLineup.expectedPoints)} fantapunti stimati`}
              tone={analysis.optimalLineup.status === 'partial_estimate' ? 'warning' : 'normal'}
            />
            <MetricCard label="Regola cambi" value={analysis.roster.substitutionPolicy === 'same_role' ? 'Stesso ruolo' : 'Qualsiasi ruolo'} detail={`${analysis.roster.maxSubstitutions} sostituzioni massimo`} />
            <MetricCard label="Riserve" value={analysis.bench.length} detail="Nell’ordine salvato" />
          </section>
          {analysis.optimalLineup.status !== 'insufficient_data' && (
            <section className="panel">
              <div className="panel-heading"><div><p className="eyebrow">FORMAZIONE OTTIMALE</p><h2>Modulo {analysis.optimalLineup.formation}</h2></div><span className="pill pill-neutral">{analysis.optimalLineup.strategy === 'risk_averse' ? 'Modalità prudente' : analysis.optimalLineup.status === 'partial_estimate' ? 'Stima parziale' : 'Stima storica'}</span></div>
              <p className="method-note">{analysis.optimalLineup.caveat}</p>
              <div className="lineup-grid">{analysis.optimalLineup.players.map((player) => <div className="lineup-player" key={player.id}><span>{player.role}</span><strong>{player.fullName}</strong><small>IS {displayNumber(player.IS, 0)} · {displayNumber(player.expectedPoints.value)} pt</small></div>)}</div>
            </section>
          )}
          <section className="panel">
            <div className="panel-heading"><div><p className="eyebrow">CAMBI CONTESTUALI</p><h2>Da verificare su formazioni ufficiali</h2></div></div>
            {analysis.substitutionPlan.status === 'nessuna_assenza_confermata'
              ? <EmptyState title="Nessuna assenza confermata dai dati importati" text="Il sistema non deduce indisponibilità o panchine senza una fonte registrata." />
              : <div className="decision-list">{analysis.substitutionPlan.substitutions.map((item, index) => <div key={`${item.out}-${index}`}><strong>{item.out}</strong><span>→</span><strong>{item.in ?? 'Nessuna riserva'}</strong><small>{item.reason}</small></div>)}</div>}
          </section>
          {analysis.evidenceWarnings.length > 0 && <div className="alert alert-warning">{analysis.evidenceWarnings.join(' ')}</div>}
        </>
      )}
    </>
  );
}

function BacktestPage({ window, result, busy, onWindow, onRun }) {
  const chartData = result ? [
    { name: 'Media giocatore', mae: result.baselines.rollingPlayerMean.mae },
    { name: 'Media ruolo', mae: result.baselines.roleMean.mae },
    { name: 'Media corretta per ruolo', mae: result.baselines.roleShrunkMean.mae },
  ].filter((item) => item.mae !== null) : [];
  return (
    <>
      <PageHeading
        eyebrow="VALIDAZIONE TEMPORALE"
        title="Misura l’errore, non promettere accuratezza."
        description="Backtest walk-forward sui fantavoti importati: ogni stima usa esclusivamente osservazioni precedenti al target."
      />
      <form className="panel backtest-form" onSubmit={onRun}>
        <div className="panel-heading"><div><p className="eyebrow">FINESTRA DI VALUTAZIONE</p><h2>Confronto con baseline semplici</h2></div></div>
        <div className="backtest-inputs">
          <label className="field"><span>Dal (facoltativo)</span><input type="date" value={window.from} onChange={(event) => onWindow((current) => ({ ...current, from: event.target.value }))} /></label>
          <label className="field"><span>Al (facoltativo)</span><input type="date" value={window.through} onChange={(event) => onWindow((current) => ({ ...current, through: event.target.value }))} /></label>
          <button className="button button-primary" disabled={busy}>Esegui backtest</button>
        </div>
        <p className="muted">Le date vuote usano tutti i dati fino a oggi. I dati successivi al target sono esclusi.</p>
      </form>
      {!result ? (
        <section className="panel"><EmptyState title="Nessun backtest eseguito" text="Scegli una finestra temporale e avvia il calcolo sui dati disponibili." /></section>
      ) : (
        <>
          <section className="metric-grid">
            <MetricCard label="Target valutati" value={result.observationsEvaluated} detail={`${result.targetsSkippedWithoutHistory} saltati senza storico`} />
            <MetricCard label="MAE modello" value={displayNumber(result.baselines.roleShrunkMean.mae, 3)} detail="Errore assoluto medio · più basso è meglio" />
            <MetricCard label="RMSE modello" value={displayNumber(result.baselines.roleShrunkMean.rmse, 3)} detail="Radice errore quadratico medio" />
            <MetricCard label="Accuratezza dichiarata" value="Nessuna" detail="Non viene dichiarata senza evidenza misurata" />
          </section>
          <section className="panel chart-panel">
            <div className="panel-heading"><div><p className="eyebrow">BASELINE</p><h2>Errore assoluto medio</h2></div><span className="muted">MAE inferiore indica errore minore su questa finestra</span></div>
            {chartData.length ? (
              <Suspense fallback={<div className="chart-loading">Caricamento grafico…</div>}>
                <BacktestChart data={chartData} />
              </Suspense>
            ) : <EmptyState title="Campione insufficiente" text="Importa fantavoti storici consecutivi per confrontare le baseline." />}
            <div className="baseline-grid">
              {Object.entries(result.baselines).map(([key, metrics]) => (
                <div key={key}><span>{key === 'rollingPlayerMean' ? 'Media giocatore' : key === 'roleMean' ? 'Media ruolo' : 'Media corretta per ruolo'}</span><strong>MAE {displayNumber(metrics.mae, 3)}</strong><small>{metrics.samples} osservazioni</small></div>
              ))}
            </div>
          </section>
          <section className="panel"><p className="method-note">{result.methodology} {result.leakageProtection}</p></section>
        </>
      )}
    </>
  );
}

function ImportsPage({
  csvText,
  filename,
  lastImport,
  busy,
  localMode,
  onCsv,
  onFilename,
  onFile,
  onSubmit,
  onExportCsv,
  onBackup,
  localFactCount,
  canExportLocalData,
}) {
  return (
    <>
      <PageHeading
        eyebrow="INGESTIONE DATI"
        title="Importa solo ciò che puoi documentare."
        description={localMode
          ? 'Importa un CSV reale: verrà salvato solo nel browser e usato per le analisi locali.'
          : 'CSV e inserimento manuale sono disponibili. Non sono configurate API sportive senza permessi verificati.'}
      />
      <section className="two-column import-layout">
        <form className="panel import-form" onSubmit={onSubmit}>
          <div className="panel-heading"><div><p className="eyebrow">CSV MANUALE</p><h2>Carica statistiche e dati</h2></div><span className="pill pill-neutral">{localMode ? 'Salvataggio locale' : 'Fonte: manuale'}</span></div>
          <label className="field"><span>Seleziona file CSV</span><input type="file" accept=".csv,text/csv" onChange={onFile} /></label>
          <label className="field"><span>Nome file</span><input value={filename} onChange={(event) => onFilename(event.target.value)} maxLength="255" /></label>
          <label className="field"><span>Contenuto CSV</span><textarea value={csvText} onChange={(event) => onCsv(event.target.value)} rows="13" placeholder="season,full_name,role,club_name,fact_type,fact_value,observed_at,confidence,source_reference&#10;2026/27,Nome Giocatore,A,Club,fantasy_vote,6.5,2026-10-01,0.8,fonte:ref" /></label>
          <button className="button button-primary" disabled={busy || !csvText.trim()}>Importa e registra provenienza</button>
          <p className="muted">{localMode
            ? 'Osservazioni duplicate non vengono ricreate. I dati restano nel browser corrente: esporta e conserva il CSV originale.'
            : 'L’import è atomico e idempotente. Correzioni e timestamp sono conservati nella cronologia.'}</p>
        </form>
        <div className="stacked-panels">
          {localMode && (
            <section className="panel">
              <p className="eyebrow">TRASFERIMENTO E BACKUP</p>
              <h2>Conserva i dati di questo browser</h2>
              <p>Il CSV contiene tutti i fatti importati nel formato già accettato dal backend. Il backup JSON conserva anche rose e configurazioni locali.</p>
              <div className="form-actions">
                <button className="button button-secondary" type="button" onClick={onExportCsv} disabled={!canExportLocalData || !localFactCount}>Esporta {localFactCount} dati in CSV</button>
                <button className="button button-quiet" type="button" onClick={onBackup} disabled={!canExportLocalData}>Scarica backup completo</button>
              </div>
            </section>
          )}
          <section className="panel">
            <p className="eyebrow">FORMATO</p><h2>Campi obbligatori</h2>
            <div className="field-chips">{['season', 'full_name', 'role', 'club_name', 'fact_type', 'fact_value', 'observed_at'].map((field) => <code key={field}>{field}</code>)}</div>
            <p>Ruoli ammessi: P, D, C, A. La data deve essere ISO 8601. `confidence` (0–1) e `source_reference` sono facoltativi.</p>
            <p className="muted">Esempi di tipi supportati: fantasy_vote, goals, assists, minutes, availability, suspension, ballot, probable_starting, official_starting, lineup_probability, result, market_price.</p>
            <a className="text-link" href={`data:text/csv;charset=utf-8,${encodeURIComponent(CSV_TEMPLATE)}`} download="fantacalcio-import.csv">Scarica intestazioni CSV</a>
          </section>
          <section className="panel">
            <p className="eyebrow">ULTIMO IMPORT</p><h2>{lastImport?.filename ?? 'Nessun import eseguito'}</h2>
            {lastImport ? (
              <>
                <span className={`pill pill-${lastImport.status === 'succeeded' ? 'healthy' : 'degraded'}`}>{statusLabel(lastImport.status)}</span>
                <p>Inizio: {formatDate(lastImport.startedAt)}</p>
                <p>{lastImport.rowsSeen} righe · {lastImport.playersCreated} nuovi giocatori · {lastImport.factsCreated} nuovi dati · {lastImport.factsUpdated} aggiornati</p>
                {lastImport.error && <p className="inline-error">{lastImport.error}</p>}
              </>
            ) : <p>I dati verranno tracciati con fonte, istante e cronologia delle modifiche.</p>}
          </section>
        </div>
      </section>
    </>
  );
}

function PageHeading({ eyebrow, title, description }) {
  return <section className="page-heading"><p className="eyebrow">{eyebrow}</p><h1>{title}</h1><p>{description}</p></section>;
}

function MetricCard({ label, value, detail, tone = 'normal' }) {
  return <article className={`metric-card metric-${tone}`}><span>{label}</span><strong>{value}</strong><small>{detail}</small></article>;
}

function EmptyState({ title, text }) {
  return <div className="empty-state"><span className="empty-mark">—</span><strong>{title}</strong><p>{text}</p></div>;
}

function Recommendation({ label, item }) {
  return <div className="recommendation"><span>{label}</span><strong>{recommendationLabel(item.status)}</strong><small>{item.reason}</small></div>;
}
