/**
 * Missions panel — client half.
 *
 * It only shows what the host half gives it: a normalized list and one error
 * per project. No token, no direct call to a tracker.
 *
 * Two views: a Dashboard that has nothing to show yet, and the mission list as
 * one outline shared by the Missions and Done tabs, with a filter bar on top.
 */
window.__ModuleLoader__.load({
  id: '@daedalforge/dsh-missions',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const module = { exports: {} }
    const exports = module.exports

    /* __VIEW__ */
    /* __ART__ */

    /** Plugin context captured at apply time: gives access to uiWorkspace. */
    let appContext = null

    /**
     * Resolve a service from the slot-injected props.
     *
     * A missing service must degrade, never take the panel down.
     */
    function service(services, name) {
      try {
        return services?.getService?.(name) ?? null
      } catch {
        return null
      }
    }

    /** Workspace records known to the app, as a plain array. */
    function workspaceRecords(services) {
      try {
        const workspaces = service(services, 'workspaces')
        const snapshot = workspaces?.list?.getSnapshot?.() ?? workspaces?.list?.() ?? []
        return Array.isArray(snapshot) ? snapshot : []
      } catch {
        return []
      }
    }

    /**
     * Name a Session the drawer just created.
     *
     * `session.rename` is the explicit user title: it pins the Session, so the
     * first message no longer retitles it. The Host normalizes the text; a
     * refused rename leaves the open gesture as it was.
     */
    async function renameMissionSession(reference, title) {
      const session = reference?.binding?.session
      if (!session || typeof session.rename !== 'function') return
      try {
        await session.rename(title)
      } catch {
        // The title is a name, not a condition: the Session still opens.
      }
    }

    /**
     * Open a session in the code workspace and prefill its draft.
     *
     * The prompt is written into the composer, never sent: the user keeps the
     * hand on the send button. A title, when the gesture has one, is written
     * before the Session is published so the sidebar never shows it unnamed.
     */
    async function openMissionSession(services, prompt, workspaceId, workspaceRoot, title = null) {
      // The reference implementation: resolve the workspace record, then let
      // uiWorkspace create, attach and open the session in one gesture.
      const ui = service(services, 'uiWorkspace')
      const records = workspaceRecords(services)
      const target =
        records.find((record) => record?.path === workspaceRoot) ?? records[0] ?? null
      // The host resolves the id even when the client cannot list workspaces.
      const id = target?.workspaceId ?? target?.id ?? workspaceId
      const sessions = service(services, 'sessions')
      const canCreate = Boolean(sessions && typeof sessions.create === 'function')

      // Reference path: startSession creates, attaches, opens and prefills in one
      // gesture — the prompt goes into the composer, nothing is sent.
      //
      // It is the only call: connectWorkspace would first create a blank session
      // for startSession to re-target, which costs a Host round-trip and leaves
      // nothing behind. It returns no identity, so a named gesture cannot use
      // it: the title must be written before the Session is published, and only
      // the id-returning path below can name. startSession stays the fallback
      // when the panel cannot reach the session controller — the Session then
      // opens unnamed, which is what every gesture did before names existed.
      if (!(title !== null && canCreate) && ui && typeof ui.startSession === 'function' && id) {
        try {
          ui.startSession(id, { prompt })
          return {
            sessionId: null,
            prefilledBy: 'uiWorkspace.startSession',
            openedBy: 'uiWorkspace.startSession',
          }
        } catch (error) {
          return { sessionId: null, prefilledBy: null, openedBy: null, uiError: error?.message ?? String(error) }
        }
      }

      if (!canCreate) throw new Error('the sessions service is not reachable from this panel')

      const created = await sessions.create(id ? { workspaceId: id } : {})
      const sessionId = typeof created === 'string' ? created : created?.sessionId
      if (!sessionId) throw new Error('the session was created without an id')

      let prefilledBy = null

      /** Write into the composer through whichever surface actually answers. */
      const prefill = (binding) => {
        const session = binding?.session
        const candidats = ['conversation', 'uiConversation', 'conversation.input']
          .map((nom) => service(services, nom))
          .map((valeur) => valeur?.input ?? valeur)
          .filter((valeur) => valeur && typeof valeur.requestDraftInitialization === 'function')

        for (const candidat of candidats) {
          try {
            candidat.requestDraftInitialization(binding, { prompt, whenDraftExists: 'replace' })
            return 'conversation.input'
          } catch {
            // try the next surface
          }
        }
        if (typeof session?.requestDraftInitialization === 'function') {
          try {
            session.requestDraftInitialization({ prompt, whenDraftExists: 'replace' })
            return 'session.requestDraftInitialization'
          } catch {
            // fall through
          }
        }
        if (typeof session?.setDraft === 'function') {
          try {
            session.setDraft(prompt)
            return 'session.setDraft'
          } catch {
            // fall through
          }
        }
        return null
      }

      await sessions.using(sessionId, { source: 'missions' }, async (reference) => {
        if (title !== null) await renameMissionSession(reference, title)
        prefilledBy = prefill(reference?.binding)
      })

      if (!prefilledBy && typeof sessions.binding === 'function') {
        prefilledBy = prefill(sessions.binding(sessionId))
      }

      if (!prefilledBy) {
        // The composer is out of reach: put the brief on the clipboard instead of
        // losing it, and say so.
        try {
          await navigator.clipboard.writeText(prompt)
          prefilledBy = 'clipboard'
        } catch {
          // nothing else to offer
        }
      }

      // Navigation is a separate service: creating a Session does not open it.
      // Try every surface that could take the user there, and say which one did.
      let openedBy = null
      for (const nom of ['uiWorkspace', 'workspaceNavigation', 'navigation']) {
        const surface = service(services, nom)
        if (surface && typeof surface.openSession === 'function') {
          try {
            surface.openSession(sessionId)
            openedBy = `${nom}.openSession`
            break
          } catch {
            // try the next surface
          }
        }
      }

      return { sessionId, prefilledBy, openedBy }
    }

    const LIST_URL = 'missions/api/list'
    // The creation form: the options one read at open, the epics of the chosen
    // project, then the canonical payload. The host validates and the tracker
    // writes; the panel never names a tracker field.
    const CREATE_URL = 'missions/api/create'
    const CREATE_EPICS_URL = 'missions/api/create/epics'
    // The Done tab's badge reads this count at mount. The closed lines stay on
    // demand, behind `?done=1` on the list route above.
    const DONE_COUNT_URL = 'missions/api/done/count'
    const DECLARE_URL = 'missions/api/branches'
    // The outline reads every declared checklist once, when the tab opens: a
    // short cache on the host serves the second open, not the first keystroke.
    const CHECKLIST_INDEX_URL = 'missions/api/checklist-index'
    const BLOCKED_URL = 'missions/api/blocked'
    const PRIORITY_URL = 'missions/api/priority'
    const POINTS_URL = 'missions/api/points'
    // A pin is this checkout's reading order, not a tracker field: the host
    // writes `missions/pins.yml` and the list lifts the mission to the top.
    const PIN_URL = 'missions/api/pin'
    // The Tasks badge's number, read at mount: the open tasks, from the local
    // store alone. The list and its writes stay on the route below.
    const TASKS_COUNT_URL = 'missions/api/tasks/count'
    // Personal tasks live on this machine alone: one read, one write, and no
    // tracker reader behind either of them.
    const TASKS_URL = 'missions/api/tasks'
    // The pushpin of a pinned row: a crossbar, a stem, the body, the point.
    // The drawer's button draws its own, wider, from `ActionIcon`.
    const PIN_MARK_PATH = 'M6 2h4M8 2v4M5.3 6h5.4l-1.1 3.4H6.4L5.3 6ZM8 9.4V14'
    // The one gesture that deletes a branch: it sends a key and the host owns
    // the proof, the refusals, and every writing command.
    const LOCAL_CLOSE_URL = 'missions/api/local-close'
    // Archiving moves a done mission's folder out of Done: the host checks the
    // tracker, the panel only sends the key.
    const ARCHIVE_URL = 'missions/api/archive'
    // The batch archive moves what the Done list shows in one request: the
    // panel sends the keys it rendered, the host proves each one `done`.
    const ARCHIVE_BATCH_URL = 'missions/api/archive-batch'
    const JOURNAL_URL = 'missions/api/journal'
    const CHECKLIST_URL = 'missions/api/checklist'
    // The Tolgee import reads the branch's diff and writes the XLIFF in the
    // mission folder: Tolgee itself is never called, the file is the deliverable.
    const TOLGEE_URL = 'missions/api/tolgee'
    const WORKFLOWS_URL = 'missions/api/workflows'
    const WORKFLOW_MODEL_URL = 'missions/api/workflows/model'
    // Les action flows sont des entrées de la même liste : une seule lecture
    // les rapporte, et leur propre route les enregistre.
    const ACTION_FLOW_MODEL_URL = 'missions/api/action-flows/model'
    // The playbook pages: the list the section shows, then the page the editor
    // reads and writes. A save carries the version it read, and the host
    // applies the CLI's own rules before writing — the panel never judges.
    const PLAYBOOKS_URL = 'missions/api/playbooks'
    const PLAYBOOK_PAGE_URL = 'missions/api/playbooks/page'
    const REPOSITORIES_URL = 'missions/api/repositories'
    // The dashboard's digest of the root: the same scan, answered from the
    // host's five-minute memory. Its `refresh=1` query is the section's Retry.
    const REPOSITORIES_SUMMARY_URL = 'missions/api/repositories/summary'
    // The tab badge reads this one at mount: the count costs no git process,
    // where the list above pays two calls per entry.
    const REPOSITORIES_COUNT_URL = 'missions/api/repositories/count'
    const REPOSITORY_URL = 'missions/api/repositories/detail'
    const REPOSITORY_HISTORY_URL = 'missions/api/repositories/commits'
    // The one write of the tab: bring a worktree's branch back into its main
    // checkout. A refusal answers 409 with the sentence that says why.
    const REPOSITORY_ADOPT_URL = 'missions/api/repositories/adopt'
    // The tab's other write: delete a worktree's folder and keep its branch.
    // It asks twice when the folder holds ignored entries, then posts again.
    const REPOSITORY_REMOVE_URL = 'missions/api/repositories/remove'
    // The tab's third write, and its only one that leaves the machine: send a
    // worktree's branch to its remote under a lease. It asks nothing — the
    // lease refuses a ref that moved, and `main` never leaves — and a refusal
    // carries git's own sentence in the banner.
    const REPOSITORY_PUSH_URL = 'missions/api/repositories/push'
    // The one branch the send never writes, on the worktree and on its
    // upstream. The server owns the rule; the row only stops the click and
    // names it, because a disabled button gets no pointer for its tooltip.
    const PROTECTED_BRANCH = 'main'
    // The tally of the panel's own gestures. One POST per gesture, never an
    // await: counting is a side note, never a step of what the user asked for.
    const USAGE_URL = 'missions/api/usage'

    /**
     * One gesture, counted — and nothing else.
     *
     * The POST is fired and forgotten: a tally that could refuse a click, or
     * hold it, would be a toll on the panel. No await, no error path, no state;
     * and if `fetch` is missing, the gesture still happens.
     */
    function track(element, detail) {
      try {
        if (typeof fetch !== 'function') return
        const name = detail === undefined || detail === null || detail === ''
          ? null
          : String(detail).slice(0, USAGE_MAX_DETAIL)
        const body = name === null ? { element } : { element, detail: name }
        const posted = fetch(USAGE_URL, {
          method: 'POST',
          headers: { accept: 'application/json', 'content-type': 'application/json' },
          body: JSON.stringify(body),
          // A gesture that leaves the panel — opening a session, a ticket —
          // must still be counted after the page it was made on is gone.
          keepalive: true,
        })
        if (posted && typeof posted.catch === 'function') posted.catch(() => {})
      } catch {
        // Counting never breaks the gesture it counts.
      }
    }
  // L'ordre de la méthode, connu avant que le serveur ait répondu : il valide
  // l'étape que la session a laissée ouverte.
  const WORKFLOW_STEPS = ['cadrage', 'execution', 'review', 'cloture']
  const WORKFLOW_KIND_LABELS = { etape: 'étapes', statuts: 'statuts' }
  const WORKFLOW_FORM = { title: '', description: '', kind: 'etape', local: false }
  // Un action flow n'est ni un genre de workflow ni un cinquième modèle : la
  // clé de session le préfixe pour qu'un flow et un workflow homonymes ne se
  // confondent pas à la réouverture du panneau.
  const ACTION_FLOW_KIND = 'action-flow'
  const ACTION_FLOW_KEY_PREFIX = 'action-flow:'
  const ACTION_FLOW_LABEL = 'Action flow'
  const actionFlowKey = (flow) => `${ACTION_FLOW_KEY_PREFIX}${flow}`
    const REFRESH_MS = 60000
    // The pointer rests this long before the bubble opens: fast enough to read
    // as an answer, slow enough that crossing the row opens nothing.
    const TIP_DELAY = 120

    const STATE_LABELS = {
      'to-refine': 'to refine',
      ready: 'ready',
      'in-progress': 'in progress',
      'in-review': 'in review',
      'ready-for-prod': 'ready for prod',
      done: 'done',
      unknown: 'unknown state',
    }
    const TYPE_LABELS = { bug: 'bug', story: 'story' }
    const TYPE_OPTIONS = [
      { id: 'bug', name: 'Bug' },
      { id: 'story', name: 'Story' },
    ]
    const PRIORITY_LABELS = { urgent: 'Urgent', high: 'High', normal: 'Normal', low: 'Low' }
    const DEFAULT_TASK_PRIORITY = 'normal'
    // Le repère de priorité : le nombre de barres allumées porte le niveau.
    const PRIORITY_LEVELS = { low: 1, normal: 2, high: 3 }
    const PRIORITY_BARS = [
      { x: 0.5, y: 7, height: 4.5 },
      { x: 4.5, y: 4, height: 7.5 },
      { x: 8.5, y: 1, height: 10.5 },
    ]

    // Each tab declares what it reads: the tracker tabs share one read, so one
    // failure speaks for both. `badge` names the count the tab carries: the
    // open missions the list already holds, the root's repositories, read on
    // its own route, the declared closed missions, counted at mount by their
    // own route, or the open personal tasks, counted from their local store by
    // a route of their own. Done also reads the tracker, in its own perimeter —
    // closed missions the machine declares, with a bar and a read of their own,
    // paid when the tab opens.
    // Settings reads neither the tracker nor the open list: its sections carry
    // their own source, so no perimeter is declared here.
    const TABS = [
      { id: 'dashboard', label: 'Dashboard', source: 'tracker' },
      { id: 'missions', label: 'Missions', source: 'tracker', badge: 'missions' },
      { id: 'done', label: 'Done', source: 'tracker', badge: 'done' },
      // Personal tasks are no mission: the tab reads its own local store, and
      // counts the tasks still open — a number this machine alone proves.
      { id: 'tasks', label: 'Tasks', source: 'host', badge: 'tasks' },
      // The repositories tab reads the host, not the tracker: it declares its
      // own source, so it never wears the tracker's banner.
      { id: 'repositories', label: 'Repositories', source: 'host', badge: 'repositories' },
      // Settings gathers the views that read neither the tracker nor the open
      // list: each section below declares its perimeter instead.
      { id: 'settings', label: 'Settings' },
    ]

    // The views Settings gathers, in the order the navigation shows them: a
    // section's `source` is the perimeter the panel reads for it, so the banner
    // and the 60 s tick follow the section, never the Settings tab.
    const SETTINGS_VIEWS = [
      { id: 'usage', label: 'Usage', source: 'host' },
      { id: 'workflows', label: 'Workflows', source: 'files' },
      // The playbook is the method itself: the five pages a session reads and
      // the panel can now edit, next to the workflows that name them.
      { id: 'playbook', label: 'Playbook', source: 'files' },
    ]
    const SETTINGS_IDS = SETTINGS_VIEWS.map((entry) => entry.id)

    // What the tab state may hold: the ids the bar actually renders, so a
    // stored tab that no longer exists falls back to the first one.
    const TAB_IDS = TABS.map((entry) => entry.id)

    // The drawer keeps its own sections: the panel tabs above switch views, these
    // switch what a single mission shows. 'details' is the resting tab.
    const DRAWER_TABS = [
      { id: 'details', label: 'Details' },
      { id: 'journal', label: 'Journal' },
      { id: 'checklist', label: 'Checklist' },
    ]

    // The repository drawer has its own sections: the repository as a whole,
    // its linked checkouts, and one branch's history.
    const REPOSITORY_TABS = [
      { id: 'details', label: 'Details' },
      { id: 'worktrees', label: 'Worktrees' },
      { id: 'history', label: 'History' },
    ]

    const THEMES = [
      { id: 'default', label: 'Default' },
      { id: 'manga', label: 'Naruto' },
    ]
    const THEME_KEY = 'missions.theme'

    /** The persisted theme; a storage failure must never take the panel down. */
    function readTheme() {
      try {
        if (typeof localStorage === 'undefined') return 'default'
        const stored = localStorage.getItem(THEME_KEY)
        return THEMES.some((theme) => theme.id === stored) ? stored : 'default'
      } catch {
        return 'default'
      }
    }

    /**
     * The session storage the filter bar lives in, or null.
     *
     * Session storage is the app's lifetime: the bar survives a view switch and
     * a reload, and the window closing is what clears it. A storage that is
     * missing or throws leaves the panel working, on the empty bar.
     */
    function filterStorage() {
      try {
        return typeof sessionStorage === 'undefined' ? null : sessionStorage
      } catch {
        return null
      }
    }

    const CSS = `
.missions-panel { position: relative; display: flex; flex-direction: column; height: 100%; container-type: inline-size; contain: layout; min-height: 0; color: var(--dsw-alias-label-primary, #1f1f1f); font-size: 13px; line-height: 1.5; }
.missions-head { display: flex; align-items: center; gap: 12px; padding: 24px 28px 0; flex: none; }
.missions-title { margin: 0; font-size: 19px; font-weight: 650; letter-spacing: -.015em; }
.missions-scope { color: var(--dsw-alias-label-tertiary, #7a7168); font-size: 12px; }
.missions-actions { margin-left: auto; display: flex; gap: 8px; }
.missions-btn { height: 30px; padding: 0 11px; border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.12)); border-radius: 7px; background: transparent; color: var(--dsw-alias-label-secondary, #4a4a4a); font: inherit; font-size: 12px; cursor: pointer; }
.missions-btn:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(0,0,0,.04)); color: var(--dsw-alias-label-primary, #1f1f1f); }
.missions-btn:disabled { opacity: .55; cursor: default; }
.missions-tabs { display: flex; gap: 24px; margin-top: 16px; padding: 0 28px; border-bottom: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.10)); flex: none; overflow-x: auto; scrollbar-width: none; }
/* A third tab plus its badge can outgrow a narrow panel: the row scrolls instead of clipping a label, and the bar it would draw is hidden. */
.missions-tabs::-webkit-scrollbar { display: none; }
.missions-tab { height: 36px; padding: 0; border: 0; border-bottom: 2px solid transparent; background: none; color: var(--dsw-alias-label-tertiary, #7a7168); font: inherit; font-size: 12.5px; display: inline-flex; align-items: center; gap: 7px; cursor: pointer; }
.missions-tab:hover { color: var(--dsw-alias-label-primary, #1f1f1f); }
.missions-tab[aria-selected="true"] { color: var(--dsw-alias-label-primary, #1f1f1f); border-bottom-color: var(--dsw-alias-label-primary, #1f1f1f); font-weight: 600; }
.missions-tab-count { min-width: 18px; padding: 0 5px; border-radius: 9px; background: color-mix(in srgb, currentColor 10%, transparent); color: var(--dsw-alias-label-tertiary, #7a7168); font-size: 11px; font-weight: 500; text-align: center; }
.missions-tab-count-loader { display: inline-flex; align-items: center; justify-content: center; height: 1lh; }
.missions-tab-count-loader svg { display: block; animation: missions-tab-count-spin 1.1s linear infinite; }
@keyframes missions-tab-count-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .missions-tab-count-loader svg { animation: none; } }
/* A tab's drawing sits in front of its label, 16 px high, taking the tab's own
   colour: a selected tab inks its icon too. */
.missions-tab-icon { flex: none; display: block; }
/* Settings: a vertical list of the views that read nothing tracked, then the
   section itself. Both columns start at the top; the nav never scrolls alone. */
.missions-settings { display: grid; grid-template-columns: 168px minmax(0, 1fr); gap: 20px; align-items: start; padding-top: 8px; }
.missions-settings-nav { display: flex; flex-direction: column; gap: 2px; padding: 4px; border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.10)); border-radius: 10px; }
.missions-settings-tab { display: flex; align-items: center; gap: 8px; height: 31px; padding: 0 9px; border: 0; border-radius: 7px; background: none; color: var(--dsw-alias-label-secondary, #4a4a4a); font: inherit; font-size: 12px; text-align: left; cursor: pointer; }
.missions-settings-tab:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(0,0,0,.04)); color: var(--dsw-alias-label-primary, #1f1f1f); }
.missions-settings-tab[aria-selected="true"] { background: color-mix(in srgb, var(--dsw-alias-label-primary, #1f1f1f) 8%, transparent); color: var(--dsw-alias-label-primary, #1f1f1f); font-weight: 600; }
.missions-settings-tab:focus-visible { outline: 2px solid color-mix(in srgb, var(--dsw-alias-label-primary, #1f1f1f) 45%, transparent); outline-offset: 1px; }
.missions-settings-panel { min-width: 0; container-type: inline-size; }
/* The Usage tab's note moves inside its section: a note under the report, not
   a second column that would steal the width of the graph next door. */
.missions-settings-note { margin-top: 18px; padding: 10px 12px; border: 1px dashed var(--dsw-alias-border-l2, rgba(0,0,0,.14)); border-radius: 9px; }
.missions-settings-note-text { margin: 0; color: var(--dsw-alias-label-tertiary, #7a7168); font-size: 11.5px; line-height: 1.5; }
/* A narrow panel keeps the two sections reachable: the nav folds above them. */
@media (max-width: 860px) {
  .missions-settings { grid-template-columns: minmax(0, 1fr); }
  .missions-settings-nav { flex-direction: row; flex-wrap: wrap; }
}
.missions-toolbar { display: flex; flex-direction: column; gap: 10px; padding: 16px 28px 0; flex: none; }
.missions-toolbar-top { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
/* The view's own command: one icon, its name carried by aria-label and data-tip. */
.missions-icon-btn { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 32px; height: 32px; padding: 0; border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.12)); border-radius: 8px; background: var(--dsw-alias-bg-layer-1, #ffffff); color: var(--dsw-alias-label-secondary, #4a4a4a); cursor: pointer; }
.missions-icon-btn:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(0,0,0,.04)); color: var(--dsw-alias-label-primary, #1f1f1f); }
.missions-icon-btn:disabled { opacity: .55; cursor: default; }
.missions-icon-btn:focus-visible { outline: 2px solid color-mix(in srgb, var(--dsw-alias-label-primary, #1f1f1f) 45%, transparent); outline-offset: 2px; }
.missions-icon-btn svg { display: block; }
/* The panel's one tooltip: a layer at the root, placed from the trigger's box
   and kept inside the panel's, so neither the list's scroll nor the drawer's
   clips it. It never takes the pointer: the trigger underneath keeps the
   hover. An icon whose button can be disabled sits in a wrapper, because a
   disabled control receives no pointer event at all. */
.missions-tip { position: absolute; z-index: 40; max-width: 260px; padding: 5px 8px; border: 1px solid var(--dsw-alias-border-l2, GrayText); border-radius: 6px; background: var(--dsw-alias-bg-layer-1, Canvas); color: var(--dsw-alias-label-primary, CanvasText); font-size: 11.5px; line-height: 1.45; box-shadow: 0 6px 16px color-mix(in srgb, var(--dsw-alias-label-primary, CanvasText) 16%, transparent); pointer-events: none; opacity: 0; visibility: hidden; transform: translateY(2px); transition: opacity .1s ease, transform .1s ease; }
.missions-tip[data-side="top"] { transform-origin: 50% 100%; }
.missions-tip[data-side="bottom"] { transform-origin: 50% 0; transform: translateY(-2px); }
.missions-tip[data-shown="true"] { opacity: 1; visibility: visible; transform: none; }
@media (prefers-reduced-motion: reduce) { .missions-tip { transition: none; } }
/* The wrapper of a gesture that can be disabled: it is what receives the
   pointer and the focus, the button keeps its look and its place in the row. */
.missions-tip-anchor { display: inline-flex; flex: none; }
/* The batch archive: the list's gesture, wider than an icon because its label
   carries the number of rows it names. Armed, it keeps the danger family of
   the drawer's archive so the second click reads as the one that moves. */
.missions-batch-btn { flex: none; display: inline-flex; align-items: center; gap: 6px; height: 32px; padding: 0 11px; border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.12)); border-radius: 8px; background: var(--dsw-alias-bg-layer-1, #ffffff); color: var(--dsw-alias-label-secondary, #4a4a4a); cursor: pointer; font: inherit; font-size: 12px; white-space: nowrap; }
.missions-batch-btn:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(0,0,0,.04)); color: var(--dsw-alias-label-primary, #1f1f1f); }
.missions-batch-btn:disabled { opacity: .55; cursor: default; }
.missions-batch-btn:focus-visible { outline: 2px solid color-mix(in srgb, var(--dsw-alias-label-primary, #1f1f1f) 45%, transparent); outline-offset: 2px; }
.missions-batch-btn svg { display: block; }
.missions-batch-btn--armed { border-color: transparent; background: var(--dsw-alias-label-danger, #b42318); color: #fff; }
.missions-batch-btn--armed:hover { background: color-mix(in srgb, var(--dsw-alias-label-danger, #b42318) 86%, #000); color: #fff; }
.missions-batch-note { margin: 8px 2px 0; font-size: 12px; line-height: 1.45; color: var(--dsw-alias-label-secondary, #4a4a4a); }
.missions-batch-note--error { color: var(--dsw-alias-label-danger, #b42318); }
.missions-icon-shuriken { animation: missions-shuriken-spin 7s linear infinite; }
@keyframes missions-shuriken-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .missions-icon-shuriken { animation: none; } }
.missions-icon-seal { animation: missions-seal-stamp 6s ease-in-out infinite; transform-box: view-box; transform-origin: center; overflow: visible; }
@keyframes missions-seal-stamp {
  0% { transform: scale(1.32) rotate(-10deg); }
  6% { transform: scale(.95) rotate(0deg); }
  12% { transform: scale(1) rotate(0deg); }
  50% { transform: scale(1.32) rotate(10deg); }
  56% { transform: scale(.95) rotate(0deg); }
  62% { transform: scale(1) rotate(0deg); }
  100% { transform: scale(1.32) rotate(-10deg); }
}
@media (prefers-reduced-motion: reduce) { .missions-icon-seal { animation: none; } }
/* The stamp: the pen's gesture, replayed by the drawing's key after a
   successful write — the click lands before the list moves. The wrapper
   presses in then springs back; the pin itself drops and straightens. */
.missions-pin-icon { position: relative; display: inline-flex; }
.missions-pin-icon--stamped { animation: missions-pin-stamp 340ms cubic-bezier(.2,.72,.3,1) both; }
@keyframes missions-pin-stamp {
  0% { transform: scale(1); }
  28% { transform: scale(.88); }
  62% { transform: scale(1.07); }
  100% { transform: scale(1); }
}
.missions-pin-icon--stamped .missions-icon-pin { animation: missions-pin-drop 340ms cubic-bezier(.2,.72,.3,1) both; }
@keyframes missions-pin-drop {
  0% { transform: translateY(-3px) rotate(-9deg); }
  55% { transform: translateY(0) rotate(2deg); }
  100% { transform: translateY(0) rotate(0deg); }
}
/* The click's ring opens around the button, then dies out. Its box is the
   button's (the icon sits 9.5 px inside it), so it reads at the same size. */
.missions-pin-icon--stamped::before { content: ""; position: absolute; inset: -9.5px; border: 1.5px solid currentColor; border-radius: 9px; opacity: 0; pointer-events: none; animation: missions-pin-ring 340ms ease-out both; }
@keyframes missions-pin-ring {
  0% { opacity: .4; transform: scale(.94); }
  60% { opacity: .16; }
  100% { opacity: 0; transform: scale(1.32); }
}
@media (prefers-reduced-motion: reduce) {
  .missions-pin-icon--stamped { animation: none; }
  .missions-pin-icon--stamped .missions-icon-pin { animation: none; }
  .missions-pin-icon--stamped::before { animation: none; }
}
/* Planted, the pin sways on its mark, and a quiet ring passes at the end of
   each cycle: the drawing moves, the row does not. */
.missions-action--pinned .missions-icon-pin { animation: missions-pin-sway 3.6s ease-in-out infinite; transform-box: view-box; transform-origin: center; overflow: visible; }
@keyframes missions-pin-sway {
  0%, 100% { transform: rotate(-4deg); }
  50% { transform: rotate(4deg); }
}
.missions-action--pinned .missions-pin-icon::after { content: ""; position: absolute; inset: -9.5px; border: 1.5px solid currentColor; border-radius: 9px; opacity: 0; pointer-events: none; animation: missions-pin-ping 3.6s ease-out infinite; }
@keyframes missions-pin-ping {
  0%, 66% { opacity: 0; transform: scale(.96); }
  70% { opacity: .32; }
  100% { opacity: 0; transform: scale(1.34); }
}
/* Stamped and pinned at once: the fall finishes, then the sway takes over.
   Without this rule the sway (declared later, same specificity) would cancel
   the fall on the pinning gesture — the two would never compose. */
.missions-action--pinned .missions-pin-icon--stamped .missions-icon-pin { animation: missions-pin-drop 340ms cubic-bezier(.2,.72,.3,1) both, missions-pin-sway 3.6s ease-in-out 340ms infinite; }
@media (prefers-reduced-motion: reduce) {
  .missions-action--pinned .missions-icon-pin { animation: none; }
  .missions-action--pinned .missions-pin-icon--stamped .missions-icon-pin { animation: none; }
  .missions-action--pinned .missions-pin-icon::after { animation: none; }
}
.missions-search { flex: 1 1 240px; display: flex; align-items: center; gap: 8px; height: 32px; padding: 0 11px; border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.12)); border-radius: 8px; background: var(--dsw-alias-bg-layer-1, #ffffff); color: var(--dsw-alias-label-tertiary, #7a7168); }
.missions-search input { flex: 1; border: 0; outline: 0; background: transparent; color: var(--dsw-alias-label-primary, #1f1f1f); font: inherit; font-size: 12.5px; }
.missions-search input::placeholder { color: var(--dsw-alias-label-tertiary, #7a7168); }
.missions-filters { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.missions-select { position: relative; display: inline-flex; align-items: center; gap: 7px; height: 30px; padding: 0 8px 0 10px; border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.12)); border-radius: 8px; background: var(--dsw-alias-bg-layer-1, #ffffff); color: var(--dsw-alias-label-secondary, #4a4a4a); font: inherit; font-size: 11.5px; max-width: 300px; cursor: pointer; }
.missions-select-label { flex: none; color: var(--dsw-alias-label-tertiary, #7a7168); font-size: 10px; letter-spacing: .06em; text-transform: uppercase; }
.missions-select-value { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.missions-select svg { flex: none; color: var(--dsw-alias-label-tertiary, #7a7168); }
.missions-select[data-active="true"] { border-color: color-mix(in srgb, var(--dsw-alias-label-primary, #1f1f1f) 32%, transparent); background: color-mix(in srgb, var(--dsw-alias-label-primary, #1f1f1f) 3%, var(--dsw-alias-bg-layer-1, #ffffff)); }
.missions-select[data-active="true"] .missions-select-value { color: var(--dsw-alias-label-primary, #1f1f1f); }
.missions-select:focus-within { outline: 2px solid color-mix(in srgb, var(--dsw-alias-label-primary, #1f1f1f) 45%, transparent); outline-offset: 1px; }
.missions-select:focus-visible { outline: 2px solid color-mix(in srgb, var(--dsw-alias-label-primary, #1f1f1f) 45%, transparent); outline-offset: 1px; }
.missions-select select { position: absolute; inset: 0; width: 100%; height: 100%; opacity: 0; cursor: pointer; }
.missions-clear { flex: none; height: 30px; padding: 0 6px; border: 0; background: none; color: var(--dsw-alias-label-tertiary, #7a7168); font: inherit; font-size: 11.5px; text-decoration: underline; text-underline-offset: 3px; cursor: pointer; }
.missions-clear:hover { color: var(--dsw-alias-label-primary, #1f1f1f); }
/* Statut et priorité prennent plusieurs valeurs : un bouton ouvre leur menu. */
.missions-multi { position: relative; display: inline-flex; }
.missions-status-menu { position: absolute; top: calc(100% + 5px); left: 0; z-index: 30; min-width: 216px; padding: 5px; border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.12)); border-radius: 9px; background: var(--dsw-alias-bg-layer-1, #ffffff); box-shadow: 0 12px 28px -10px rgba(0,0,0,.35), 0 2px 6px rgba(0,0,0,.06); }
.missions-status-list { margin: 0; padding: 0; list-style: none; }
.missions-status-option { display: flex; align-items: center; gap: 8px; height: 27px; padding: 0 7px; border-radius: 6px; font-size: 11.5px; cursor: pointer; }
.missions-status-option:hover { background: color-mix(in srgb, var(--dsw-alias-label-primary, #1f1f1f) 6%, transparent); }
.missions-status-option input { flex: none; width: 13px; height: 13px; margin: 0; cursor: pointer; }
.missions-status-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.missions-status-count { color: var(--dsw-alias-label-tertiary, #7a7168); font-size: 10.5px; font-variant-numeric: tabular-nums; }
.missions-status-option[data-state="urgent"] input { accent-color: #cf222e; }
.missions-status-option[data-state="high"] input { accent-color: #bf8700; }
.missions-status-option[data-state="normal"] input { accent-color: #0969da; }
.missions-status-option[data-state="low"] input { accent-color: #7a7168; }
.missions-status-actions { display: flex; gap: 14px; margin-top: 4px; padding: 6px 7px 2px; border-top: 1px solid var(--dsw-alias-border-l1, rgba(0,0,0,.08)); }
.missions-status-actions button { padding: 0; border: 0; background: none; color: var(--dsw-alias-label-tertiary, #7a7168); font: inherit; font-size: 10.5px; text-decoration: underline; text-underline-offset: 3px; cursor: pointer; }
.missions-status-actions button:hover { color: var(--dsw-alias-label-primary, #1f1f1f); }
.missions-switch { margin-left: auto; display: inline-flex; align-items: center; gap: 7px; height: 30px; padding: 0 4px; border: 0; background: none; color: var(--dsw-alias-label-tertiary, #7a7168); font: inherit; font-size: 11.5px; cursor: pointer; }
.missions-switch-track { position: relative; display: inline-block; width: 28px; height: 16px; border-radius: 999px; border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.12)); background: color-mix(in srgb, var(--dsw-alias-label-primary, #1f1f1f) 10%, transparent); transition: background .15s ease, border-color .15s ease; }
.missions-switch-thumb { position: absolute; top: 1px; left: 1px; width: 12px; height: 12px; border-radius: 50%; background: var(--dsw-alias-bg-layer-1, #ffffff); box-shadow: 0 1px 2px rgba(0,0,0,.18); transition: transform .15s ease; }
.missions-switch[aria-checked="true"] .missions-switch-track { background: var(--dsw-alias-label-primary, #1f1f1f); border-color: transparent; }
.missions-switch[aria-checked="true"] .missions-switch-thumb { transform: translateX(12px); }
.missions-switch:focus-visible { outline: 2px solid color-mix(in srgb, var(--dsw-alias-label-primary, #1f1f1f) 45%, transparent); outline-offset: 2px; border-radius: 6px; }
@media (prefers-reduced-motion: reduce) { .missions-switch-track, .missions-switch-thumb { transition: none; } }
.missions-errors { display: flex; flex-direction: column; gap: 6px; padding: 14px 28px 0; flex: none; }
.missions-error { display: flex; gap: 8px; padding: 8px 10px; border-radius: 6px; font-size: 12px; background: color-mix(in srgb, #cf222e 10%, transparent); border: 1px solid color-mix(in srgb, #cf222e 35%, transparent); }
.missions-error b { font-weight: 600; }
/* The banner owns the retry: while it shows, the toolbar's icon is gone. */
.missions-retry { align-self: flex-start; height: 26px; padding: 0 10px; border: 1px solid color-mix(in srgb, #cf222e 45%, transparent); border-radius: 6px; background: color-mix(in srgb, #cf222e 8%, transparent); color: #cf222e; font: inherit; font-size: 11.5px; cursor: pointer; }
.missions-retry:hover { background: color-mix(in srgb, #cf222e 16%, transparent); }
.missions-content { display: flex; flex: 1; min-height: 0; align-items: stretch; }
.missions-body { flex: 1; min-width: 0; min-height: 0; overflow: auto; padding: 6px 28px 32px; }
.wf-toolbar { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; padding: 6px 0 14px; }
.wf-steps { display: flex; gap: 6px; flex-wrap: wrap; }
.wf-step { height: 28px; padding: 0 12px; border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.12)); border-radius: 999px; background: transparent; color: inherit; font: inherit; font-size: 12px; cursor: pointer; }
.wf-step[aria-pressed="true"] { background: var(--dsw-alias-interactive-bg-hover, rgba(0,0,0,.05)); border-color: var(--dsw-alias-label-primary, #1f1f1f); font-weight: 600; }
.wf-note { font-size: 12px; color: var(--dsw-alias-label-tertiary, #7a7168); margin: 0; }
.wf-layout { display: grid; grid-template-columns: minmax(0, 1fr) 300px; gap: 18px; align-items: start; }
.wf-canvas-wrap { overflow: auto; border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.10)); border-radius: 12px; background: var(--dsw-alias-bg-base, #fbfaf8); padding: 4px; }
.wf-canvas { display: block; }
.wf-node { fill: var(--dsw-alias-bg-base, #fbfaf8); stroke: var(--dsw-alias-border-l2, rgba(0,0,0,.18)); stroke-width: 1; }
.wf-node--geste { cursor: pointer; }
.wf-node--geste:hover { stroke: var(--dsw-alias-label-primary, #1f1f1f); }
.wf-node--etat { fill: var(--dsw-alias-interactive-bg-hover, rgba(0,0,0,.05)); }
.wf-node--decision { cursor: pointer; stroke-width: 1.2; }
.wf-node--decision:hover { stroke: var(--dsw-alias-label-primary, #1f1f1f); }
.wf-node--selected { stroke: var(--dsw-alias-label-primary, #1f1f1f); stroke-width: 2; }
.wf-node-label { font-size: 11.5px; fill: var(--dsw-alias-label-primary, #1f1f1f); pointer-events: none; }
.wf-node-section { font-size: 10px; fill: var(--dsw-alias-label-tertiary, #7a7168); pointer-events: none; }
.wf-link { fill: none; stroke: var(--dsw-alias-border-l2, rgba(0,0,0,.34)); stroke-width: 1.4; }
.wf-link--back { stroke-dasharray: 4 3; }
.wf-link-label { font-size: 9.5px; fill: var(--dsw-alias-label-tertiary, #7a7168); paint-order: stroke; stroke: var(--dsw-alias-bg-base, #fbfaf8); stroke-width: 3px; stroke-linejoin: round; }
.wf-side { display: flex; flex-direction: column; gap: 12px; min-width: 0; }
.wf-card { border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.10)); border-radius: 12px; padding: 12px; }
.wf-card-title { font-size: 11px; letter-spacing: .06em; text-transform: uppercase; color: var(--dsw-alias-label-tertiary, #7a7168); margin-bottom: 8px; }
.wf-field { display: flex; flex-direction: column; gap: 4px; margin-bottom: 9px; }
.wf-field > span { font-size: 10px; letter-spacing: .05em; text-transform: uppercase; color: var(--dsw-alias-label-tertiary, #7a7168); }
.wf-field input, .wf-field select, .wf-field textarea { font: inherit; font-size: 12px; height: 28px; padding: 0 7px; border-radius: 7px; border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.14)); background: transparent; color: inherit; }
.wf-field textarea { height: auto; min-height: 3lh; padding: 6px 7px; resize: vertical; }
.wf-field-hint { font-size: 10px; color: var(--dsw-alias-label-tertiary, #7a7168); }
.wf-actions { display: flex; gap: 8px; flex-wrap: wrap; }
.wf-arc { display: flex; align-items: center; gap: 6px; padding: 2px 4px; margin: 0 -4px; border-radius: 6px; font-size: 12px; cursor: pointer; }
.wf-arc:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(0,0,0,.04)); }
.wf-arc-when { color: var(--dsw-alias-label-tertiary, #7a7168); }
.wf-arc-del { border: 0; background: none; padding: 0 3px; color: #a33a2a; cursor: pointer; font-size: 13px; line-height: 1; }
.wf-error { color: #a33a2a; font-size: 12px; margin: 2px 0; }
.wf-ok { color: #3f7a4b; font-size: 12px; margin: 2px 0; }
.wf-toolbar-head { display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap; margin-right: auto; }
.wf-overview-title { margin: 0; font-size: 14px; font-weight: 650; letter-spacing: -.01em; }
.wf-primary { background: var(--dsw-alias-label-primary, #1f1f1f); border-color: transparent; color: var(--dsw-alias-bg-base, #fbfaf8); }
.wf-primary:hover { background: color-mix(in srgb, var(--dsw-alias-label-primary, #1f1f1f) 86%, var(--dsw-alias-bg-base, #fbfaf8)); color: var(--dsw-alias-bg-base, #fbfaf8); }
.wf-primary:disabled { background: var(--dsw-alias-label-primary, #1f1f1f); }
.wf-list { display: grid; grid-template-columns: repeat(auto-fill, minmax(240px, 1fr)); gap: 10px; margin: 0 0 16px; padding: 0; list-style: none; }
.wf-pick-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.wf-pick-title { font-size: 13px; font-weight: 600; }
.wf-pick-badges { display: flex; align-items: center; gap: 4px; flex: none; }
.wf-pick-local { flex: none; padding: 1px 7px; border: 1px solid color-mix(in srgb, #8250df 35%, transparent); border-radius: 999px; color: #8250df; background: color-mix(in srgb, #8250df 9%, transparent); font-size: 9.5px; letter-spacing: .06em; text-transform: uppercase; }
.wf-pick-kind { flex: none; padding: 1px 7px; border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.12)); border-radius: 999px; color: var(--dsw-alias-label-tertiary, #7a7168); font-size: 9.5px; letter-spacing: .06em; text-transform: uppercase; }
.wf-pick-summary { font-size: 12px; color: var(--dsw-alias-label-secondary, #4a4a4a); white-space: pre-line; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.wf-pick-meta { font-size: 11px; color: var(--dsw-alias-label-tertiary, #7a7168); }
.wf-pick-flow { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; font-size: 11px; color: var(--dsw-alias-label-tertiary, #7a7168); }
.wf-pick-flow code { padding: 0 4px; border-radius: 4px; background: color-mix(in srgb, currentColor 8%, transparent); font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 10px; }
.wf-flow-row { display: flex; align-items: center; gap: 6px; margin-bottom: 8px; }
.wf-flow-row input { flex: 1; min-width: 0; font: inherit; font-size: 12px; height: 28px; padding: 0 7px; border-radius: 7px; border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.14)); background: transparent; color: inherit; }
.wf-flow-row-index { flex: none; width: 20px; text-align: right; font-size: 11px; color: var(--dsw-alias-label-tertiary, #7a7168); }
.wf-flow-row .missions-btn { flex: none; }
.wf-detail-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; flex-wrap: wrap; margin: 0 0 12px; }
.wf-tabs { display: flex; gap: 6px; margin: 0 0 12px; padding-bottom: 8px; border-bottom: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.10)); }
.wf-tab { height: 28px; padding: 0 12px; border: 1px solid transparent; border-radius: 999px; background: transparent; color: inherit; font: inherit; font-size: 12px; cursor: pointer; }
.wf-tab:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(0,0,0,.05)); }
.wf-tab--active { border-color: var(--dsw-alias-label-primary, #1f1f1f); font-weight: 600; }
.wf-panel { border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.10)); border-radius: 12px; padding: 14px; }
.wf-panel-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; margin-bottom: 10px; }

.wf-detail-title { margin: 0; font-size: 15px; font-weight: 650; }
.wf-empty { display: grid; gap: 6px; padding: 30px 16px; text-align: center; }
.wf-legend { display: flex; align-items: center; gap: 6px 14px; flex-wrap: wrap; padding: 8px 4px 2px; font-size: 11px; color: var(--dsw-alias-label-tertiary, #7a7168); }
.wf-swatch { display: inline-block; width: 14px; height: 10px; border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.18)); border-radius: 3px; background: var(--dsw-alias-bg-base, #fbfaf8); }
.wf-swatch--initial { border-color: #1a7f37; background: color-mix(in srgb, #1a7f37 18%, transparent); }
.wf-swatch--terminal { border-color: #8250df; background: color-mix(in srgb, #8250df 18%, transparent); }
.wf-swatch--back { width: 18px; height: 0; border: 0; border-top: 1.5px dashed var(--dsw-alias-label-tertiary, #7a7168); border-radius: 0; background: none; }
.wf-node-id { fill: var(--dsw-alias-label-tertiary, #7a7168); font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 8.5px; pointer-events: none; }
.wf-node-label--center { text-anchor: middle; }
.wf-node-badge { fill: var(--dsw-alias-label-tertiary, #7a7168); font-size: 8px; letter-spacing: .08em; text-transform: uppercase; pointer-events: none; }
.wf-link-hit { fill: none; stroke: transparent; stroke-width: 12; }
.wf-link-group { cursor: pointer; }
.wf-link-group:focus-visible .wf-link { stroke: var(--dsw-alias-label-primary, #1f1f1f); }
.wf-link--selected { stroke: var(--dsw-alias-label-primary, #1f1f1f); stroke-width: 2; }
.wf-link-label--selected { fill: var(--dsw-alias-label-primary, #1f1f1f); }
.wf-props { margin: 8px 0; padding-top: 8px; border-top: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.08)); }
.wf-prop { display: flex; justify-content: space-between; gap: 10px; margin: 3px 0; font-size: 11.5px; }
.wf-prop > span { color: var(--dsw-alias-label-tertiary, #7a7168); }
.wf-prop code { font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 11px; }
.wf-map-table { width: 100%; border-collapse: collapse; margin-top: 4px; font-size: 11px; }
.wf-map-table th { padding: 2px 0; text-align: left; color: var(--dsw-alias-label-tertiary, #7a7168); font-size: 9.5px; font-weight: 600; letter-spacing: .06em; text-transform: uppercase; }
.wf-map-table td { padding: 3px 0; border-top: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.07)); vertical-align: top; }
.wf-map-table code { font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 10px; color: var(--dsw-alias-label-tertiary, #7a7168); }
.missions-drawer-close { flex: none; padding: 0 2px; border: 0; background: none; color: var(--dsw-alias-label-tertiary, #7a7168); font-size: 20px; line-height: 1; cursor: pointer; }
.wf-form { display: grid; grid-template-columns: minmax(0, 1fr); gap: 0; }
.wf-form-actions { grid-column: 1 / -1; display: flex; justify-content: flex-end; gap: 8px; margin-top: 10px; padding-top: 10px; border-top: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.08)); }
/* Playbook: a rail of the parcours on the left, the open page on the right.
   Reading shows the host's rendered markdown; Écrire swaps in the source. */
.pb-view { padding-top: 8px; }
.pb-path-layout { display: grid; grid-template-columns: 208px minmax(0, 1fr); gap: 24px; align-items: start; margin-top: 4px; }
.pb-path { min-width: 0; }
.pb-path-kicker { margin: 2px 0 9px 34px; font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 9px; letter-spacing: .09em; text-transform: uppercase; color: var(--dsw-alias-label-tertiary, #7a7168); }
.pb-path-kicker + .pb-steps { margin-top: 0; }
.pb-steps { display: flex; flex-direction: column; }
.pb-step { position: relative; display: grid; grid-template-columns: 23px minmax(0, 1fr) auto; gap: 10px; align-items: start; width: 100%; padding: 8px 4px 8px 0; border: 0; border-radius: 8px; background: none; text-align: left; color: var(--dsw-alias-label-secondary, #4a4a4a); font: inherit; cursor: pointer; }
.pb-step:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(0,0,0,.04)); }
.pb-step:disabled, .pb-seg button:disabled { opacity: .55; cursor: default; }
.pb-step:not(:last-child)::after { content: ""; position: absolute; left: 11px; top: 31px; height: calc(100% - 22px); width: 1px; background: var(--dsw-alias-border-l2, rgba(0,0,0,.10)); }
.pb-step-num { position: relative; z-index: 1; display: grid; place-items: center; width: 23px; height: 23px; border-radius: 50%; border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.15)); background: var(--dsw-alias-bg-base, #fbfaf8); font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 10px; color: var(--dsw-alias-label-tertiary, #7a7168); }
.pb-step[aria-current="true"] .pb-step-num { background: var(--dsw-alias-label-primary, #1f1f1f); border-color: var(--dsw-alias-label-primary, #1f1f1f); color: var(--dsw-alias-bg-base, #fbfaf8); }
.pb-step-body { display: flex; flex-direction: column; min-width: 0; }
.pb-step-name { font-size: 12.5px; font-weight: 600; line-height: 1.3; }
.pb-step[aria-current="true"] .pb-step-name { color: var(--dsw-alias-label-primary, #1f1f1f); }
.pb-step-states { margin-top: 3px; font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 9px; line-height: 1.4; color: var(--dsw-alias-label-tertiary, #7a7168); white-space: nowrap; }
.pb-step[aria-current="true"] .pb-step-states { color: var(--dsw-alias-label-tertiary, #7a7168); }
.pb-step--missing .pb-step-states { color: #a33a2a; }
.pb-step-lines { padding-top: 2px; font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 9.5px; color: var(--dsw-alias-label-tertiary, #7a7168); }
.pb-path-support { margin-top: 14px; padding-top: 12px; border-top: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.07)); }
.pb-main { min-width: 0; }
.pb-page-head { display: flex; align-items: flex-start; gap: 16px; }
.pb-page-head-main { flex: 1; min-width: 0; }
.pb-kicker { font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 9.5px; letter-spacing: .09em; text-transform: uppercase; color: var(--dsw-alias-label-tertiary, #7a7168); }
.pb-page-title { margin: 6px 0 5px; font-size: 18px; line-height: 1.24; font-weight: 650; letter-spacing: -.015em; }
.pb-page-meta { margin: 0; display: flex; align-items: center; gap: 7px; flex-wrap: wrap; font-size: 11.5px; color: var(--dsw-alias-label-tertiary, #7a7168); }
.pb-page-meta code { font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 10.5px; color: var(--dsw-alias-label-secondary, #4a4a4a); }
.pb-sep { color: var(--dsw-alias-label-tertiary, #7a7168); }
.pb-page-actions { display: flex; align-items: center; justify-content: flex-end; flex-wrap: wrap; gap: 8px; flex: none; padding-top: 2px; }
.pb-seg { display: inline-flex; gap: 2px; padding: 2px; border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.10)); border-radius: 8px; background: var(--dsw-alias-bg-layer-1, #ffffff); }
.pb-seg button { height: 26px; padding: 0 10px; border: 0; border-radius: 6px; background: none; color: var(--dsw-alias-label-tertiary, #7a7168); font-size: 11.5px; cursor: pointer; }
.pb-seg button[aria-pressed="true"] { background: var(--dsw-alias-interactive-bg-hover, rgba(0,0,0,.065)); color: var(--dsw-alias-label-primary, #1f1f1f); font-weight: 600; }
.pb-dirty { flex: none; padding: 1px 7px; border: 1px solid color-mix(in srgb, #a06a00 38%, transparent); border-radius: 999px; font-size: 10px; letter-spacing: .05em; text-transform: uppercase; color: #a06a00; }
.pb-contract { margin-top: 11px; padding: 8px 10px; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.10)); border-radius: 9px; background: color-mix(in srgb, currentColor 2.5%, transparent); font-size: 11.5px; color: var(--dsw-alias-label-tertiary, #7a7168); }
.pb-pill { display: inline-flex; align-items: center; height: 20px; padding: 0 7px; border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.15)); border-radius: 999px; font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 10px; color: var(--dsw-alias-label-secondary, #4a4a4a); white-space: nowrap; }
.pb-arrow { color: var(--dsw-alias-label-tertiary, #7a7168); }
.pb-contract code { font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 10.5px; color: var(--dsw-alias-label-secondary, #4a4a4a); }
.pb-gate { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin-top: 9px; }
.pb-chip { display: inline-flex; align-items: center; gap: 6px; height: 22px; padding: 0 8px; border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.10)); border-radius: 999px; background: var(--dsw-alias-bg-layer-1, #ffffff); font-size: 10.5px; color: var(--dsw-alias-label-secondary, #4a4a4a); white-space: nowrap; }
.pb-dot { flex: none; width: 6px; height: 6px; border-radius: 50%; background: #3f7a4b; }
.pb-chip--warn { border-color: color-mix(in srgb, #a06a00 38%, transparent); color: #a06a00; }
.pb-chip--warn .pb-dot { background: #a06a00; }
.pb-chip--bad { border-color: color-mix(in srgb, #a33a2a 40%, transparent); color: #a33a2a; }
.pb-chip--bad .pb-dot { background: #a33a2a; }
.pb-chip-n { font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 9.5px; color: var(--dsw-alias-label-tertiary, #7a7168); }
.pb-chip--warn .pb-chip-n, .pb-chip--bad .pb-chip-n { color: inherit; }
.pb-doc { max-width: 740px; margin-top: 14px; color: var(--dsw-alias-label-secondary, #4a4a4a); font-size: 13px; line-height: 1.62; }
.pb-doc > :first-child { margin-top: 0; }
.pb-doc h1 { position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0; }
.pb-doc h2 { display: flex; align-items: baseline; gap: 9px; margin: 24px 0 9px; padding-top: 15px; border-top: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.07)); font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 9.5px; font-weight: 600; letter-spacing: .10em; text-transform: uppercase; color: var(--dsw-alias-label-tertiary, #7a7168); }
.pb-doc-num { color: var(--dsw-alias-label-tertiary, #7a7168); letter-spacing: .04em; }
.pb-doc h3 { margin: 16px 0 6px; font-size: 12.5px; font-weight: 650; color: var(--dsw-alias-label-primary, #1f1f1f); }
.pb-doc p { margin: 0 0 10px; }
.pb-doc ul, .pb-doc ol { margin: 0 0 11px; padding-left: 19px; }
.pb-doc li { margin: 0 0 6px; padding-left: 1px; }
.pb-doc li::marker { color: var(--dsw-alias-label-tertiary, #7a7168); font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 11px; }
.pb-doc li.pb-doc-task { display: flex; align-items: flex-start; gap: 7px; list-style: none; }
.pb-doc li.pb-doc-task input { flex: none; margin: 4px 0 0; accent-color: #3f7a4b; }
.pb-doc strong { color: var(--dsw-alias-label-primary, #1f1f1f); font-weight: 600; }
.pb-doc em { font-style: italic; }
.pb-doc code { padding: 1px 4px; border-radius: 4px; background: color-mix(in srgb, currentColor 7%, transparent); font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 11px; color: var(--dsw-alias-label-primary, #1f1f1f); }
.pb-doc pre { margin: 0 0 12px; padding: 10px 12px; overflow: auto; border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.10)); border-radius: 8px; background: var(--dsw-alias-bg-layer-1, #ffffff); }
.pb-doc pre code { padding: 0; background: none; font-size: 11.5px; }
.pb-doc a { color: inherit; text-decoration: underline; text-underline-offset: 2px; }
.pb-doc blockquote { margin: 0 0 12px; padding: 2px 0 2px 12px; border-left: 2px solid var(--dsw-alias-border-l2, rgba(0,0,0,.15)); color: var(--dsw-alias-label-tertiary, #7a7168); }
.pb-doc table { width: 100%; border-collapse: collapse; margin: 6px 0 16px; font-size: 11.5px; line-height: 1.45; }
.pb-doc thead th { padding: 0 10px 5px 0; text-align: left; vertical-align: bottom; font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 9px; font-weight: 600; letter-spacing: .07em; text-transform: uppercase; color: var(--dsw-alias-label-tertiary, #7a7168); }
.pb-doc tbody td { padding: 6px 10px 6px 0; border-top: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.07)); vertical-align: top; }
.pb-doc tbody td:first-child { white-space: nowrap; }
.pb-doc hr { border: 0; border-top: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.07)); margin: 18px 0; }
.pb-field { display: flex; flex-direction: column; gap: 6px; margin-top: 14px; }
.pb-field > span { font-size: 10px; letter-spacing: .05em; text-transform: uppercase; color: var(--dsw-alias-label-tertiary, #7a7168); }
.pb-text { box-sizing: border-box; width: 100%; min-height: 420px; padding: 10px 12px; border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.14)); border-radius: 10px; background: var(--dsw-alias-bg-layer-1, #ffffff); color: inherit; font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 12px; line-height: 1.55; resize: vertical; }
.pb-confirm { margin-top: 10px; padding: 8px 10px; border: 1px solid color-mix(in srgb, #a33a2a 35%, transparent); border-radius: 9px; }
.pb-confirm-text { margin: 0 0 8px; font-size: 12px; }
.pb-confirm-actions { display: flex; gap: 8px; justify-content: flex-end; }
.pb-note { margin: 0; font-size: 12px; color: var(--dsw-alias-label-tertiary, #7a7168); }
.pb-actions { display: flex; gap: 8px; justify-content: flex-end; margin-top: 10px; }
.pb-primary { background: var(--dsw-alias-label-primary, #1f1f1f); border-color: transparent; color: var(--dsw-alias-bg-base, #fbfaf8); }
.pb-primary:hover { background: color-mix(in srgb, var(--dsw-alias-label-primary, #1f1f1f) 86%, var(--dsw-alias-bg-base, #fbfaf8)); color: var(--dsw-alias-bg-base, #fbfaf8); }
.pb-primary:disabled { background: var(--dsw-alias-label-primary, #1f1f1f); }
.pb-status { margin-top: 10px; padding: 8px 10px; border-radius: 9px; border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.10)); }
.pb-status--ok { border-color: color-mix(in srgb, #3f7a4b 40%, transparent); }
.pb-status--error { border-color: color-mix(in srgb, #a33a2a 40%, transparent); }
.pb-status-text { margin: 0; font-size: 12px; }
.pb-status--ok .pb-status-text { color: #3f7a4b; }
.pb-status--error .pb-status-text { color: #a33a2a; }
.pb-errors { margin: 6px 0 0; padding-left: 18px; font-size: 11.5px; color: #a33a2a; }
:root[data-ds-dark-theme] .pb-chip--warn, body[data-ds-dark-theme] .pb-chip--warn, :root[data-ds-dark-theme] .pb-dirty, body[data-ds-dark-theme] .pb-dirty { border-color: color-mix(in srgb, #e0a83a 42%, transparent); color: #e0a83a; }
:root[data-ds-dark-theme] .pb-chip--warn .pb-dot, body[data-ds-dark-theme] .pb-chip--warn .pb-dot { background: #e0a83a; }
:root[data-ds-dark-theme] .pb-chip--bad, body[data-ds-dark-theme] .pb-chip--bad, :root[data-ds-dark-theme] .pb-status--error .pb-status-text, body[data-ds-dark-theme] .pb-status--error .pb-status-text, :root[data-ds-dark-theme] .pb-errors, body[data-ds-dark-theme] .pb-errors { border-color: color-mix(in srgb, #e07a6a 45%, transparent); color: #e07a6a; }
:root[data-ds-dark-theme] .pb-step--missing .pb-step-states, body[data-ds-dark-theme] .pb-step--missing .pb-step-states { color: #e07a6a; }
:root[data-ds-dark-theme] .pb-chip--bad .pb-dot, body[data-ds-dark-theme] .pb-chip--bad .pb-dot { background: #e07a6a; }
:root[data-ds-dark-theme] .pb-chip--warn.pb-chip--bad, body[data-ds-dark-theme] .pb-chip--warn.pb-chip--bad { border-color: color-mix(in srgb, #e07a6a 45%, transparent); color: #e07a6a; }
/* One card, one frame: border, radius and background are shared by every list.
   Geometry and interior belong to the variant; a static card draws no
   affordance, an interactive one owns its hover, focus ring and pressed state. */
.missions-card { display: flex; flex-direction: column; min-width: 0; border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.10)); border-radius: 12px; background: var(--dsw-alias-bg-layer-1, #ffffff); transition: border-color .15s ease, background-color .15s ease; }
.missions-card[data-interactive="true"] { cursor: pointer; }
.missions-card[data-interactive="true"]:hover { border-color: color-mix(in srgb, currentColor 22%, transparent); background: color-mix(in srgb, currentColor 3%, var(--dsw-alias-bg-layer-1, #ffffff)); }
.missions-card[data-interactive="true"]:focus-visible { outline: 2px solid color-mix(in srgb, var(--dsw-alias-label-primary, #1f1f1f) 45%, transparent); outline-offset: 2px; }
.missions-card[data-interactive="true"][aria-pressed="true"] { border-color: var(--dsw-alias-label-primary, #1f1f1f); box-shadow: inset 0 0 0 1px var(--dsw-alias-label-primary, #1f1f1f); }
.missions-card--pick { width: 100%; gap: 6px; padding: 12px; text-align: left; font: inherit; color: inherit; }
.missions-card[data-priority="urgent"] { border-left: 3px solid #cf222e; padding-left: 14px; }
@media (prefers-reduced-motion: reduce) { .missions-card { transition: none; } }
.missions-card-top { display: flex; align-items: center; gap: 6px; }
.missions-prio { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 12px; height: 12px; color: var(--dsw-alias-label-tertiary, #7a7168); }
.missions-prio svg { display: block; width: 100%; height: 100%; }
.missions-prio[data-priority="urgent"] { width: 14px; height: 14px; color: #cf222e; }
.missions-prio[data-priority="high"] { color: #bf8700; }
.missions-prio[data-priority="normal"] { color: var(--dsw-alias-label-secondary, #4a4a4a); }
.missions-prio .prio-bar, .missions-prio .prio-mark { fill: currentColor; }
.missions-prio .prio-bar--off { opacity: .22; }
.missions-prio .prio-chip { fill: currentColor; opacity: .13; }
.missions-prio .prio-none { fill: none; stroke: currentColor; stroke-width: 1.25; stroke-dasharray: 2.4 2; }
:root[data-ds-dark-theme] .missions-prio[data-priority="urgent"], body[data-ds-dark-theme] .missions-prio[data-priority="urgent"] { color: #ff7b72; }
:root[data-ds-dark-theme] .missions-prio[data-priority="urgent"] .prio-chip, body[data-ds-dark-theme] .missions-prio[data-priority="urgent"] .prio-chip { opacity: .2; }
:root[data-ds-dark-theme] .missions-prio[data-priority="high"], body[data-ds-dark-theme] .missions-prio[data-priority="high"] { color: #e3b341; }
.missions-card-title { font-size: 13.5px; font-weight: 550; line-height: 1.4; letter-spacing: -.005em; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.missions-card-foot { display: flex; align-items: center; gap: 8px; margin-top: auto; color: var(--dsw-alias-label-tertiary, #7a7168); font-size: 11px; }
.missions-loader { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 14px; min-height: 300px; padding: 40px 0; color: var(--dsw-alias-label-tertiary, #7a7168); }
.missions-loader-label { font-size: 11.5px; letter-spacing: .02em; }
.missions-spinner { width: 26px; height: 26px; border: 2.5px solid color-mix(in srgb, var(--dsw-alias-label-primary, #1f1f1f) 14%, transparent); border-top-color: var(--dsw-alias-label-primary, #1f1f1f); border-radius: 50%; animation: missions-spin .8s linear infinite; }
@keyframes missions-spin { to { transform: rotate(360deg); } }
@keyframes missions-run { from { transform: translateY(0) rotate(-4deg); } to { transform: translateY(-7px) rotate(4deg); } }
@keyframes missions-lines { from { transform: translateX(0); } to { transform: translateX(-9px); } }
@media (prefers-reduced-motion: reduce) { .missions-spinner { animation: none; } .missions-sharingan-tomoe { animation: missions-sharingan-spin 4s linear infinite; } .missions-sharingan { animation: none; } }
/* Dashboard: the work queue, then the repository digest. */
.missions-dashboard { display: flex; flex-direction: column; gap: 14px; padding-top: 2px; container-type: inline-size; }
.missions-sect { padding: 14px; border-radius: 12px; background: color-mix(in srgb, var(--dsw-alias-label-primary, #1f1f1f) 4%, transparent); }
.missions-sect-head { display: flex; align-items: baseline; gap: 10px; }
.missions-sect-title { margin: 0; font-size: 14px; font-weight: 600; letter-spacing: -.01em; }
.missions-sect-scope { color: var(--dsw-alias-label-tertiary, #7a7168); font-size: 11.5px; font-variant-numeric: tabular-nums; }
.missions-sect-link { margin-left: auto; display: inline-flex; align-items: center; gap: 6px; padding: 0; border: 0; background: none; color: var(--dsw-alias-label-tertiary, #7a7168); font: inherit; font-size: 11.5px; cursor: pointer; }
.missions-sect-link:hover, .missions-sect-link:focus-visible { color: var(--dsw-alias-label-primary, #1f1f1f); }
.missions-sect-arrow { transition: transform .15s ease; }
.missions-sect-link:hover .missions-sect-arrow { transform: translateX(2px); }
.missions-sectgrid { display: grid; grid-template-columns: repeat(6, minmax(0, 1fr)); gap: 10px; margin-top: 11px; align-items: stretch; }
.missions-dash-card--flight { grid-column: span 2; }
.missions-dash-card--queue { grid-column: span 4; }
.missions-dash-card--bugs, .missions-dash-card--stories { grid-column: span 3; }
.missions-card-head { display: flex; align-items: baseline; gap: 8px; padding: 10px 13px 4px; }
.missions-card-head-title { margin: 0; font-size: 12px; font-weight: 600; }
.missions-card-meta { margin-left: auto; color: var(--dsw-alias-label-tertiary, #7a7168); font-size: 10.5px; font-variant-numeric: tabular-nums; }
.missions-card-sub { margin: 3px 13px 0; max-width: 62ch; color: var(--dsw-alias-label-tertiary, #7a7168); font-size: 11px; line-height: 1.35; }
.missions-card-body { flex: 1; padding: 5px 13px 11px; }
.missions-dash-card--flight .missions-card-body { display: flex; flex-direction: column; }
.missions-card-empty { margin: 8px 0 6px; color: var(--dsw-alias-label-tertiary, #7a7168); font-size: 11.5px; }
.missions-card--widget .missions-card-foot { display: flex; align-items: baseline; gap: 10px; margin: auto 0 0; padding: 10px 13px 11px; border-top: 1px solid var(--dsw-alias-border-l1, rgba(0,0,0,.08)); color: var(--dsw-alias-label-tertiary, #7a7168); font-size: 10.5px; font-variant-numeric: tabular-nums; }
.missions-dash-card-note { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.missions-dash-link { margin-left: auto; display: inline-flex; align-items: center; gap: 5px; padding: 0; border: 0; border-radius: 4px; background: none; color: var(--dsw-alias-label-secondary, #4a4a4a); font: inherit; font-size: 10.5px; white-space: nowrap; cursor: pointer; }
.missions-dash-link:hover, .missions-dash-link:focus-visible { color: var(--dsw-alias-label-primary, #1f1f1f); }
.missions-dash-link:focus-visible { outline: 2px solid color-mix(in srgb, #0969da 78%, transparent); outline-offset: 2px; }
.missions-dash-link-arrow { transition: transform .15s ease; }
.missions-dash-link:hover .missions-dash-link-arrow { transform: translateX(2px); }
.missions-dash-empty { padding: 16px 2px 4px; }
.missions-dash-empty p { margin: 0; font-size: 12.5px; }
.missions-dash-empty .missions-dash-empty-hint { margin-top: 4px; color: var(--dsw-alias-label-tertiary, #7a7168); }
.missions-rows { margin: 0; padding: 0; list-style: none; }
.missions-rowitem { border-bottom: 1px solid var(--dsw-alias-border-l1, rgba(0,0,0,.07)); }
.missions-rowitem:last-child { border-bottom: 0; }
.missions-row { display: grid; grid-template-columns: 6px 56px minmax(0, 1fr) 42px 66px; align-items: center; gap: 9px; width: 100%; height: 33px; padding: 0 1px; border: 0; border-radius: 4px; background: none; color: inherit; font: inherit; text-align: left; cursor: pointer; }
.missions-dash-card--flight .missions-row, .missions-dash-card--bugs .missions-row, .missions-dash-card--stories .missions-row { grid-template-columns: 6px 56px minmax(0, 1fr) 46px; }
.missions-row:hover { background: color-mix(in srgb, var(--dsw-alias-label-primary, #1f1f1f) 5%, transparent); }
.missions-row:focus-visible { outline: 2px solid color-mix(in srgb, #0969da 78%, transparent); outline-offset: -2px; }
.missions-rowdot { width: 6px; height: 6px; border-radius: 50%; background: var(--dsw-alias-label-tertiary, #7a7168); }
.missions-rowkey { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 10.5px; color: var(--dsw-alias-label-tertiary, #7a7168); }
.missions-rowtitle { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; }
.missions-rowage { justify-self: end; font-size: 10.5px; color: var(--dsw-alias-label-tertiary, #7a7168); font-variant-numeric: tabular-nums; white-space: nowrap; }
.missions-rowage[data-quiet="true"] { color: #a06a00; font-weight: 600; }
.missions-rowverb { display: inline-flex; align-items: center; gap: 5px; justify-self: end; font-size: 10.5px; color: var(--dsw-alias-label-tertiary, #7a7168); white-space: nowrap; }
.missions-row:hover .missions-rowverb { color: var(--dsw-alias-label-primary, #1f1f1f); }
.missions-rowarrow { transition: transform .15s ease; }
.missions-row:hover .missions-rowarrow { transform: translateX(2px); }
.missions-row[data-state="in-review"] .missions-rowdot { background: #0969da; }
.missions-row[data-state="ready-for-prod"] .missions-rowdot { background: #0e7c86; }
.missions-row[data-state="in-progress"] .missions-rowdot { background: #bf8700; }
.missions-row[data-state="ready"] .missions-rowdot { background: #1a7f37; }
.missions-row[data-state="to-refine"] .missions-rowdot { background: #8250df; }
/* A repository row: the repository, its branch, why it is there, its age. */
.missions-dash-card--branches, .missions-dash-card--checkouts { grid-column: span 3; }
.missions-row--repo { grid-template-columns: minmax(0, .9fr) minmax(0, 1.1fr) auto 42px; }
.missions-rowwhy { justify-self: end; max-width: 132px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; padding: 1px 6px; border-radius: 999px; background: color-mix(in srgb, var(--dsw-alias-label-primary, #1f1f1f) 7%, transparent); color: var(--dsw-alias-label-secondary, #4a4a4a); font-size: 10px; font-variant-numeric: tabular-nums; }
.missions-rowwhy[data-reason="never-pushed"] { background: color-mix(in srgb, #bf8700 18%, transparent); color: #8a5a00; }
.missions-rowwhy[data-reason="error"] { background: color-mix(in srgb, #cf222e 14%, transparent); color: #b31d28; }
.missions-rowpoints { justify-self: end; color: var(--dsw-alias-label-tertiary, #7a7168); font-size: 10px; font-variant-numeric: tabular-nums; white-space: nowrap; }
/* A section whose read failed: the sentence and its Retry, never a zero. */
.missions-sect-error { display: flex; align-items: baseline; gap: 10px; margin-top: 11px; padding: 8px 12px; border: 1px solid color-mix(in srgb, #cf222e 32%, transparent); border-radius: 8px; background: color-mix(in srgb, #cf222e 7%, transparent); font-size: 11.5px; }
.missions-sect-error-text { min-width: 0; overflow-wrap: anywhere; color: #b31d28; }
.missions-sect-error .missions-retry { flex: none; margin-left: auto; }
@media (prefers-reduced-motion: reduce) { .missions-sect-arrow, .missions-rowarrow { transition: none; } }
@container (max-width: 820px) { .missions-sectgrid { grid-template-columns: minmax(0, 1fr); } .missions-dash-card--flight, .missions-dash-card--queue, .missions-dash-card--bugs, .missions-dash-card--stories, .missions-dash-card--branches, .missions-dash-card--checkouts { grid-column: auto; } }
.missions-queue-headtools { display: flex; align-items: center; gap: 8px; margin-left: auto; flex-wrap: wrap; }
.missions-queue-epic { height: 28px; max-width: 190px; padding: 0 8px; border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.12)); border-radius: 7px; background: var(--dsw-alias-bg-layer-1, #ffffff); color: inherit; font: inherit; font-size: 11.5px; }
.missions-queue-note { margin: 9px 0 0; color: var(--dsw-alias-label-secondary, #4a4a4a); font-size: 11.5px; }
.missions-queue-note--error { color: var(--dsw-alias-label-danger, #b42318); }
/* The queue's five segments: a pressed pill carries the segment and its count. */
.missions-segments { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 11px; }
.missions-segment { display: inline-flex; align-items: center; gap: 6px; height: 30px; padding: 0 11px; border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.12)); border-radius: 999px; background: transparent; color: var(--dsw-alias-label-secondary, #4a4a4a); font: inherit; font-size: 12px; cursor: pointer; }
.missions-segment:hover { border-color: color-mix(in srgb, var(--dsw-alias-label-primary, #1f1f1f) 22%, transparent); color: var(--dsw-alias-label-primary, #1f1f1f); }
.missions-segment[aria-pressed="true"] { border-color: transparent; background: var(--dsw-alias-button-primary-fill, #1f1f1f); color: var(--dsw-alias-label-primary-foreground, #ffffff); font-weight: 600; }
.missions-segment-count { min-width: 17px; padding: 0 5px; border-radius: 999px; background: color-mix(in srgb, currentColor 13%, transparent); font-size: 10.5px; font-variant-numeric: tabular-nums; text-align: center; }
.missions-queue-group { margin-top: 12px; }
.missions-queue-grouptitle { display: flex; align-items: center; gap: 6px; margin: 0 0 2px; color: var(--dsw-alias-label-tertiary, #7a7168); font-size: 10.5px; font-weight: 650; letter-spacing: .05em; text-transform: uppercase; }
.missions-queue-groupcount { color: var(--dsw-alias-label-tertiary, #7a7168); font-weight: 500; }
.missions-queue-item { display: flex; align-items: center; gap: 6px; border-bottom: 1px solid var(--dsw-alias-border-l1, rgba(0,0,0,.07)); }
.missions-queue-item:last-child { border-bottom: 0; }
.missions-queue-open { display: grid; grid-template-columns: 6px 60px minmax(0, 1fr) minmax(0, .7fr) 14px 42px; align-items: center; gap: 9px; flex: 1; min-width: 0; height: 33px; padding: 0 1px; border: 0; border-radius: 4px; background: none; color: inherit; font: inherit; text-align: left; cursor: pointer; }
.missions-queue-open:hover { background: color-mix(in srgb, var(--dsw-alias-label-primary, #1f1f1f) 5%, transparent); }
.missions-queue-open:focus-visible { outline: 2px solid color-mix(in srgb, #0969da 78%, transparent); outline-offset: -2px; }
.missions-rowepic { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--dsw-alias-label-tertiary, #7a7168); font-size: 10.5px; }
.missions-queue-actions { display: flex; align-items: center; gap: 4px; flex: none; }
.missions-action--compact { height: 27px; padding: 0 9px; border-radius: 7px; font-size: 11px; }
/* A named gesture's menu: the drawer's opens upwards, a row's downwards. */
.missions-more { position: relative; display: inline-flex; }
.missions-menu { position: absolute; z-index: 30; bottom: calc(100% + 6px); left: 0; min-width: 250px; max-width: 320px; padding: 4px; border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.14)); border-radius: 9px; background: var(--dsw-alias-bg-layer-1, #ffffff); box-shadow: 0 14px 34px color-mix(in srgb, #000 18%, transparent); display: flex; flex-direction: column; }
.missions-menu--row { top: calc(100% + 4px); right: 0; bottom: auto; left: auto; }
.missions-menu-item { display: flex; flex-direction: column; gap: 1px; width: 100%; padding: 7px 9px; border: 0; border-radius: 6px; background: none; color: inherit; font: inherit; text-align: left; text-decoration: none; cursor: pointer; }
.missions-menu-item:hover { background: color-mix(in srgb, var(--dsw-alias-label-primary, #1f1f1f) 6%, transparent); }
.missions-menu-item:focus-visible { outline: 2px solid color-mix(in srgb, var(--dsw-alias-label-primary, #1f1f1f) 45%, transparent); outline-offset: -2px; }
.missions-menu-item:disabled { opacity: .5; cursor: default; }
.missions-menu-label { font-size: 12px; font-weight: 550; }
.missions-menu-desc { color: var(--dsw-alias-label-tertiary, #7a7168); font-size: 10.5px; line-height: 1.35; }
.missions-menu-item--danger .missions-menu-label { color: var(--dsw-alias-label-danger, #b42318); }
/* The panel's confirmation overlays the drawer it belongs to. */
.missions-confirm { position: fixed; inset: 0; z-index: 60; display: grid; place-items: center; padding: 18px; background: color-mix(in srgb, #000 26%, transparent); }
.missions-confirm-box { width: min(100%, 430px); padding: 16px; border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.14)); border-radius: 12px; background: var(--dsw-alias-bg-layer-1, #ffffff); color: var(--dsw-alias-label-primary, #1f1f1f); box-shadow: 0 24px 60px color-mix(in srgb, #000 26%, transparent); }
.missions-confirm-title { margin: 0 0 8px; font-size: 14px; font-weight: 650; }
.missions-confirm-body { font-size: 12px; line-height: 1.55; color: var(--dsw-alias-label-secondary, #4a4a4a); }
.missions-confirm-body p { margin: 0; }
.missions-confirm-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 14px; }
.missions-confirm-primary { border-color: transparent; background: var(--dsw-alias-button-primary-fill, #1f1f1f); color: var(--dsw-alias-label-primary-foreground, #ffffff); font-weight: 600; }
.missions-confirm-danger { border-color: transparent; background: var(--dsw-alias-label-danger, #b42318); color: #ffffff; font-weight: 600; }
.missions-drawer-goto { margin-left: auto; height: 26px; padding: 0 9px; border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.12)); border-radius: 7px; background: transparent; color: var(--dsw-alias-label-secondary, #4a4a4a); font: inherit; font-size: 11px; white-space: nowrap; cursor: pointer; }
.missions-drawer-goto:hover { color: var(--dsw-alias-label-primary, #1f1f1f); background: var(--dsw-alias-interactive-bg-hover, rgba(0,0,0,.05)); }
.missions-drawer-goto + .missions-drawer-close { margin-left: 4px; }
@container (max-width: 860px) {
  .missions-queue-open { grid-template-columns: 6px 54px minmax(0, 1fr) 42px; }
  .missions-rowepic, .missions-queue-open .missions-prio { display: none; }
}
@container (max-width: 960px) {
  .missions-content[data-view="dashboard"] { flex-direction: column; }
  .missions-content[data-view="dashboard"] .missions-drawer { width: 100%; max-width: none; max-height: 55%; border-left: 0; border-top: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.12)); }
}
.missions-drawer { position: relative; flex: none; width: 380px; max-width: 46%; display: flex; flex-direction: column; gap: 16px; padding: 16px 22px 24px; overflow: auto; border-left: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.12)); animation: missions-slide .14s ease; }
@keyframes missions-slide { from { opacity: 0 } to { opacity: 1 } }
@media (prefers-reduced-motion: reduce) { .missions-drawer { animation: none; } }
.missions-drawer-head { display: flex; align-items: flex-start; gap: 12px; }
.missions-drawer-key { font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 11.5px; color: var(--dsw-alias-label-tertiary, #7a7168); }
.missions-drawer-title { margin: 6px 0 0; font-size: 15px; font-weight: 600; line-height: 1.4; }
.missions-drawer-close { margin-left: auto; width: 28px; height: 28px; flex: none; display: grid; place-items: center; border: 1px solid transparent; border-radius: 7px; background: transparent; color: var(--dsw-alias-label-tertiary, #7a7168); cursor: pointer; }
.missions-drawer-close:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(0,0,0,.05)); color: var(--dsw-alias-label-primary, #1f1f1f); }
.missions-drawer-tabs { display: flex; gap: 18px; border-bottom: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.10)); }
.missions-drawer-tab { height: 30px; padding: 0; border: 0; border-bottom: 2px solid transparent; background: none; color: var(--dsw-alias-label-tertiary, #7a7168); font: inherit; font-size: 11.5px; display: inline-flex; align-items: center; cursor: pointer; }
.missions-drawer-tab:hover { color: var(--dsw-alias-label-primary, #1f1f1f); }
.missions-drawer-tab[aria-selected="true"] { color: var(--dsw-alias-label-primary, #1f1f1f); border-bottom-color: var(--dsw-alias-label-primary, #1f1f1f); font-weight: 600; }
.missions-drawer-panel { display: flex; flex-direction: column; gap: 16px; }
.missions-drawer-panel .missions-props, .missions-drawer-panel .missions-journal, .missions-drawer-panel .missions-checklist { padding-top: 0; border-top: 0; }
/* The creation form pairs the two short vocabularies and reuses the drawer's
   properties grid for the two lines the host owns. */
.missions-create-pair { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 10px; }
.missions-create-pair .wf-field { margin-bottom: 9px; }
.missions-drawer--fill .missions-drawer-panel { flex: 1; min-height: 120px; }
.missions-drawer--fill .missions-drawer-panel > section { display: flex; flex-direction: column; flex: 1; min-height: 0; }
.missions-drawer--fill .missions-journal-text, .missions-drawer--fill .missions-checklist-body { max-height: none; flex: 1; min-height: 0; }
.missions-drawer--fill .missions-checklist-body { align-content: start; }
.missions-drawer--fill .missions-journal-text:focus-visible, .missions-drawer--fill .missions-checklist-body:focus-visible { outline: 2px solid currentColor; outline-offset: 2px; }
.missions-props { display: grid; grid-template-columns: 96px 1fr; gap: 9px 12px; margin: 0; font-size: 12px; }
.missions-props dt { color: var(--dsw-alias-label-tertiary, #7a7168); }
.missions-props dd { margin: 0; color: var(--dsw-alias-label-primary, #1f1f1f); overflow-wrap: anywhere; }
/* The foot stacks only the names that must stay readable — a destructive
   gesture confirms with its own text — then one row of icon gestures: each
   icon carries its name in data-tip and aria-label, and the gestures a
   blocker can disable sit in a wrapper that takes the events. */
.missions-drawer-foot { display: flex; flex-direction: column; gap: 8px; margin-top: auto; }
.missions-drawer-actions { display: flex; flex-direction: row; flex-wrap: wrap; align-items: center; gap: 6px; }
.missions-action { height: 34px; display: inline-flex; align-items: center; justify-content: center; gap: 8px; padding: 0 12px; border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.14)); border-radius: 8px; background: transparent; color: var(--dsw-alias-label-primary, #1f1f1f); font: inherit; font-size: 12.5px; text-decoration: none; cursor: pointer; }
.missions-action:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(0,0,0,.05)); }
/* The session gestures sit in one row: a square icon button keeps the family's
   colour, primary state and disabled state instead of borrowing another one. */
.missions-action--icon { width: 34px; height: 34px; flex: none; padding: 0; gap: 0; }
.missions-action--icon svg { display: block; }
.missions-action:focus-visible { outline: 2px solid color-mix(in srgb, var(--dsw-alias-label-primary, #1f1f1f) 45%, transparent); outline-offset: 2px; }
.missions-action--primary { border-color: transparent; background: var(--dsw-alias-button-primary-fill, #1f1f1f); color: var(--dsw-alias-label-primary-foreground, #ffffff); font-weight: 600; }
.missions-action--primary:hover { filter: brightness(1.06); background: var(--dsw-alias-button-primary-fill, #1f1f1f); }
.missions-action:disabled { opacity: .55; cursor: default; }
/* Closing the local checkout deletes a branch: the colour says so, and the
   second click is the confirmation. */
.missions-action--danger { border-color: color-mix(in srgb, var(--dsw-alias-label-danger, #b42318) 38%, transparent); color: var(--dsw-alias-label-danger, #b42318); }
.missions-action--danger:hover { background: color-mix(in srgb, var(--dsw-alias-label-danger, #b42318) 7%, transparent); }
/* The first click of a destructive gesture arms it: the drawing turns into a
   check and the button fills with the danger colour, so the armed state is
   visible without reading a tooltip. */
.missions-action--danger-armed { border-color: transparent; background: var(--dsw-alias-label-danger, #b42318); color: #fff; }
.missions-action--danger-armed:hover { background: color-mix(in srgb, var(--dsw-alias-label-danger, #b42318) 86%, #000); }
.missions-action--armed { border-color: transparent; background: var(--dsw-alias-label-primary, #1f1f1f); color: #fff; }
/* Planted, the pin is drawn in the button's own ink: an outer frame and an
   inner filet on the panel's ground, no fill. The drawing names the state;
   the ink names the action, so a host theme without our skin keeps it legible. */
.missions-action--pinned { position: relative; border: 1.5px solid var(--dsw-alias-label-primary, #1f1f1f); background: transparent; color: var(--dsw-alias-label-primary, #1f1f1f); box-shadow: none; }
.missions-action--pinned:hover { background: transparent; color: var(--dsw-alias-label-primary, #1f1f1f); }
.missions-action--pinned::before { content: ""; position: absolute; inset: 4px; border: 1.5px solid currentColor; border-radius: 4px; opacity: .9; pointer-events: none; }
/* Waiting, the pin keeps no frame: the double filet is the planted state's
   mark. The frame keeps the planted width (1,5 px) while transparent, so the
   button's border box and inner box do not move when it plants. */
.missions-action--pin:not(.missions-action--pinned) { border: 1.5px solid transparent; }
.missions-drawer-note--error { color: var(--dsw-alias-label-danger, #b42318); }
.missions-drawer-note { color: var(--dsw-alias-label-tertiary, #7a7168); font-size: 11.5px; }
.missions-drawer-note--blocked { color: var(--dsw-alias-label-secondary, #5c534b); }
.missions-declare { display: grid; gap: 8px; padding-top: 10px; border-top: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.08)); }
.missions-declare-field { display: grid; gap: 4px; }
.missions-declare-label { color: var(--dsw-alias-label-tertiary, #7a7168); font-size: 10.5px; letter-spacing: .04em; text-transform: uppercase; }
.missions-declare-input { height: 28px; padding: 0 8px; border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.14)); border-radius: 6px; background: var(--dsw-alias-bg-layer-1, #ffffff); color: var(--dsw-alias-label-primary, #1f1f1f); font: inherit; font-size: 12px; }
.missions-declare-input:focus { outline: 2px solid color-mix(in srgb, var(--dsw-alias-label-primary, #1f1f1f) 40%, transparent); outline-offset: 1px; }
.missions-declare-save { height: 28px; border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.14)); border-radius: 6px; background: transparent; color: var(--dsw-alias-label-primary, #1f1f1f); font: inherit; font-size: 12px; cursor: pointer; }
.missions-declare-save:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, rgba(0,0,0,.05)); }
.missions-declare-save:disabled { opacity: .55; cursor: default; }
.missions-declare-note { margin: 0; color: var(--dsw-alias-label-secondary, #5c534b); font-size: 11.5px; }
.missions-declare-note--error { color: var(--dsw-alias-label-danger, #b42318); }
.missions-pairs { display: grid; gap: 6px; }
.missions-pairs-list { margin: 0; padding: 0; list-style: none; display: grid; gap: 4px; }
.missions-pairs-item { display: flex; align-items: baseline; gap: 6px; flex-wrap: wrap; font-size: 12px; color: var(--dsw-alias-label-primary, #1f1f1f); }
.missions-pairs-branch { font-family: var(--skin-mono, ui-monospace, monospace); font-size: 11.5px; }
.missions-pairs-base { color: var(--dsw-alias-label-secondary, #5c534b); }
.missions-pairs-first { color: var(--dsw-alias-label-tertiary, #7a7168); font-size: 10.5px; letter-spacing: .04em; text-transform: uppercase; }
/* The Tolgee report: the keys the branch's changed files call that a locale
   misses, then the keys that cannot be imported before they are written in
   the reference. */
.missions-tolgee { display: grid; gap: 8px; padding-top: 10px; border-top: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.08)); }
.missions-tolgee-block { display: grid; gap: 6px; }
.missions-tolgee-title { margin: 0; color: var(--dsw-alias-label-tertiary, #7a7168); font-size: 10.5px; letter-spacing: .04em; text-transform: uppercase; }
.missions-tolgee-list { display: grid; gap: 4px; margin: 0; padding: 0; list-style: none; font-size: 11.5px; }
.missions-tolgee-key { display: flex; gap: 6px; justify-content: space-between; align-items: baseline; }
.missions-tolgee-key code { overflow-wrap: anywhere; }
.missions-tolgee-missing { color: var(--dsw-alias-label-tertiary, #7a7168); white-space: nowrap; }
.missions-tolgee-note { margin: 0; color: var(--dsw-alias-label-secondary, #5c534b); font-size: 11.5px; }
.missions-tolgee-note--error { color: var(--dsw-alias-label-danger, #b42318); }
/* Blocked: a label of the tracker, whose reason is a comment of the ticket. */
.missions-blocked { display: grid; gap: 8px; padding: 10px; border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.10)); border-radius: 8px; }
.missions-blocked[data-blocked="true"] { border-color: color-mix(in srgb, var(--dsw-alias-label-danger, #b42318) 38%, transparent); background: color-mix(in srgb, var(--dsw-alias-label-danger, #b42318) 6%, transparent); }
.missions-blocked-head { display: flex; align-items: center; gap: 8px; }
.missions-blocked-title { font-size: 12px; font-weight: 600; color: var(--dsw-alias-label-primary, #1f1f1f); }
.missions-blocked-head .missions-switch { margin-left: auto; }
.missions-blocked-field { display: grid; gap: 4px; }
.missions-blocked-label { color: var(--dsw-alias-label-tertiary, #7a7168); font-size: 10.5px; letter-spacing: .04em; text-transform: uppercase; }
.missions-blocked-input { width: 100%; min-height: 56px; padding: 6px 8px; resize: vertical; border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.14)); border-radius: 6px; background: var(--dsw-alias-bg-layer-1, #ffffff); color: var(--dsw-alias-label-primary, #1f1f1f); font: inherit; font-size: 12px; line-height: 1.45; }
.missions-blocked-input:focus { outline: 2px solid color-mix(in srgb, var(--dsw-alias-label-primary, #1f1f1f) 40%, transparent); outline-offset: 1px; }
.missions-blocked-actions { display: flex; gap: 6px; }
.missions-blocked-apply, .missions-blocked-cancel { height: 28px; padding: 0 10px; border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.14)); border-radius: 6px; background: transparent; color: var(--dsw-alias-label-primary, #1f1f1f); font: inherit; font-size: 12px; cursor: pointer; }
.missions-blocked-apply { border-color: transparent; background: var(--dsw-alias-label-danger, #b42318); color: #ffffff; font-weight: 600; }
.missions-blocked-apply:hover:not(:disabled) { filter: brightness(1.06); }
.missions-blocked-cancel:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, rgba(0,0,0,.05)); }
.missions-blocked-apply:disabled, .missions-blocked-cancel:disabled { opacity: .55; cursor: default; }
.missions-blocked-hint, .missions-blocked-note { margin: 0; font-size: 11.5px; color: var(--dsw-alias-label-tertiary, #7a7168); }
.missions-blocked-reason { display: grid; gap: 4px; min-width: 0; }
.missions-blocked-reason-meta { color: var(--dsw-alias-label-tertiary, #7a7168); font-size: 10.5px; }
.missions-blocked-reason-text { margin: 0; color: var(--dsw-alias-label-primary, #1f1f1f); font-size: 12px; line-height: 1.45; white-space: pre-wrap; overflow-wrap: anywhere; }
.missions-blocked-reason-link { width: fit-content; color: #0969da; font-size: 11.5px; text-decoration: underline; }
.missions-blocked-reason-note { margin: 0; color: var(--dsw-alias-label-tertiary, #7a7168); font-size: 11.5px; }
.missions-blocked-note--error { color: var(--dsw-alias-label-danger, #b42318); }
/* The dependencies that hold a mission: a key to open, the state it waits at. */
.missions-blocked-by { display: grid; gap: 4px; min-width: 0; }
.missions-blocked-by-list { display: flex; flex-wrap: wrap; gap: 6px; margin: 0; padding: 0; list-style: none; }
.missions-blocked-by-item { display: inline-flex; align-items: baseline; gap: 4px; padding: 1px 6px; border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.14)); border-radius: 999px; background: var(--dsw-alias-bg-layer-1, #ffffff); font-size: 11.5px; }
.missions-blocked-by-link { color: #0969da; text-decoration: underline; }
.missions-blocked-by-state { color: var(--dsw-alias-label-tertiary, #7a7168); }
/* La priorité s'édite dans la ligne : le select garde la taille du volet. */
.missions-priority-select { max-width: 100%; height: 24px; padding: 0 4px; border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.14)); border-radius: 6px; background: var(--dsw-alias-bg-layer-1, #ffffff); color: var(--dsw-alias-label-primary, #1f1f1f); font: inherit; font-size: 12px; }
.missions-priority-select:focus { outline: 2px solid color-mix(in srgb, var(--dsw-alias-label-primary, #1f1f1f) 40%, transparent); outline-offset: 1px; }
.missions-priority-select:disabled { opacity: .6; }
.missions-priority-note { margin: 0 0 10px; font-size: 11.5px; color: var(--dsw-alias-label-tertiary, #7a7168); }
.missions-priority-note--error { color: var(--dsw-alias-label-danger, #b42318); }
/* Les points suivent la même ligne : même taille, même focus, même note. */
.missions-points-select { max-width: 100%; height: 24px; padding: 0 4px; border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.14)); border-radius: 6px; background: var(--dsw-alias-bg-layer-1, #ffffff); color: var(--dsw-alias-label-primary, #1f1f1f); font: inherit; font-size: 12px; }
.missions-points-select:focus { outline: 2px solid color-mix(in srgb, var(--dsw-alias-label-primary, #1f1f1f) 40%, transparent); outline-offset: 1px; }
.missions-points-select:disabled { opacity: .6; }
.missions-points-note { margin: 0 0 10px; font-size: 11.5px; color: var(--dsw-alias-label-tertiary, #7a7168); }
.missions-points-note--error { color: var(--dsw-alias-label-danger, #b42318); }
.missions-journal { display: grid; gap: 6px; padding-top: 10px; border-top: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.08)); }
.missions-journal-head { display: flex; align-items: baseline; gap: 8px; }
.missions-journal-meta { min-width: 0; color: var(--dsw-alias-label-tertiary, #7a7168); font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 10px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.missions-journal-text { max-height: 220px; margin: 0; padding: 9px 10px; overflow: auto; border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.08)); border-radius: 6px; background: var(--dsw-alias-bg-layer-1, #ffffff); color: var(--dsw-alias-label-secondary, #5c534b); font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 11px; line-height: 1.55; white-space: pre-wrap; overflow-wrap: anywhere; }
.missions-journal-hint { margin: 0; color: var(--dsw-alias-label-tertiary, #7a7168); font-size: 11.5px; }
.missions-checklist { display: grid; gap: 6px; padding-top: 10px; border-top: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.08)); }
.missions-checklist-head { display: flex; align-items: baseline; gap: 8px; }
.missions-checklist-meta { color: var(--dsw-alias-label-tertiary, #7a7168); font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 10px; white-space: nowrap; }
.missions-checklist-body { display: grid; gap: 4px; max-height: 260px; padding: 9px 10px; overflow: auto; border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.08)); border-radius: 6px; background: var(--dsw-alias-bg-layer-1, #ffffff); }
.missions-checklist-title { margin-top: 6px; color: var(--dsw-alias-label-primary, #1f1f1f); font-size: 11.5px; font-weight: 600; }
.missions-checklist-title:first-child { margin-top: 0; }
.missions-checklist-subtitle { margin-top: 4px; color: var(--dsw-alias-label-secondary, #5c534b); font-size: 11px; font-weight: 600; }
.missions-checklist-item { display: grid; grid-template-columns: 12px 1fr; gap: 7px; align-items: start; color: var(--dsw-alias-label-secondary, #5c534b); font-size: 11.5px; line-height: 1.5; }
.missions-checklist-box { width: 11px; height: 11px; margin-top: 3px; border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.35)); border-radius: 2px; }
.missions-checklist-box[aria-checked="true"] { border-color: var(--dsw-alias-label-primary, #1f1f1f); background: var(--dsw-alias-label-primary, #1f1f1f); }
.missions-checklist-box[aria-checked="true"]::after { content: '✓'; display: block; color: var(--dsw-alias-bg-layer-1, #ffffff); font-size: 9px; line-height: 10px; text-align: center; }
.missions-checklist-box[aria-checked="mixed"] { border-color: var(--dsw-alias-label-tertiary, #7a7168); background: color-mix(in srgb, var(--dsw-alias-label-tertiary, #7a7168) 30%, transparent); }
.missions-checklist-box[aria-checked="mixed"]::after { content: '–'; display: block; color: var(--dsw-alias-label-primary, #1f1f1f); font-size: 9px; line-height: 9px; text-align: center; }
.missions-checklist-item[data-state="checked"] .missions-checklist-text { color: var(--dsw-alias-label-tertiary, #7a7168); }
.missions-checklist-bullet { padding-left: 19px; color: var(--dsw-alias-label-secondary, #5c534b); font-size: 11.5px; line-height: 1.5; }
.missions-checklist-text, .missions-checklist-note { margin: 0; color: var(--dsw-alias-label-tertiary, #7a7168); font-size: 11px; line-height: 1.5; }
.missions-checklist-hint { margin: 0; color: var(--dsw-alias-label-tertiary, #7a7168); font-size: 11.5px; }
.missions-drawer--empty { justify-content: center; align-items: center; border-left: 1px dashed var(--dsw-alias-border-l2, rgba(0,0,0,.10)); }
.missions-drawer-hint { max-width: 220px; margin: 0; color: var(--dsw-alias-label-tertiary, #7a7168); font-size: 12px; text-align: center; }

/* Repositories: one row per clone the host found in the workspace root. The
   commit column gives way first when the panel gets narrow. */
.missions-repos { padding-top: 14px; }
.missions-repo-grid { display: grid; grid-template-columns: minmax(0, 1.15fr) minmax(0, .95fr) 86px minmax(0, 1.55fr) 58px; gap: 12px; align-items: center; }
.missions-repo-head { display: flex; align-items: center; gap: 4px; padding: 0 0 7px; border-bottom: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.12)); color: var(--dsw-alias-label-tertiary, #7a7168); font-size: 9.5px; letter-spacing: .07em; text-transform: uppercase; }
.missions-repo-headgrid { flex: 1 1 auto; min-width: 0; padding: 0 10px; }
.missions-repo-headgrid > span:last-child { justify-self: end; }
.missions-repo-headmain { flex: none; width: 80px; }
.missions-repo-rowitem { display: flex; align-items: center; gap: 4px; margin: 0; padding: 0; list-style: none; border-bottom: 1px solid var(--dsw-alias-border-l1, rgba(0,0,0,.07)); }
.missions-repo-rowitem:last-child { border-bottom: 0; }
.missions-repo { flex: 1 1 auto; min-width: 0; height: 36px; padding: 0 10px; border: 0; border-radius: 5px; background: none; color: inherit; font: inherit; text-align: left; cursor: pointer; }
.missions-repo-main-slot { flex: none; width: 80px; }
.missions-repo-main, .missions-repo-push, .missions-repo-remove { display: inline-flex; align-items: center; justify-content: center; flex: none; width: 24px; height: 24px; padding: 0; border: 0; border-radius: 5px; background: none; color: var(--dsw-alias-label-tertiary, #7a7168); cursor: pointer; }
.missions-repo-main:hover:not(:disabled), .missions-repo-push:hover:not(:disabled), .missions-repo-remove:hover:not(:disabled) { background: color-mix(in srgb, var(--dsw-alias-label-primary, #1f1f1f) 7%, transparent); color: var(--dsw-alias-label-primary, #1f1f1f); }
.missions-repo-main:focus-visible, .missions-repo-push:focus-visible, .missions-repo-remove:focus-visible { outline: 2px solid color-mix(in srgb, var(--dsw-alias-label-primary, #1f1f1f) 45%, transparent); outline-offset: 1px; }
.missions-repo-main:disabled, .missions-repo-push:disabled, .missions-repo-remove:disabled { opacity: .4; cursor: default; }
.missions-repo-remove:hover:not(:disabled) { color: #cf222e; }
.missions-repo:hover { background: color-mix(in srgb, var(--dsw-alias-label-primary, #1f1f1f) 5%, transparent); }
.missions-repo:focus-visible { outline: 2px solid color-mix(in srgb, var(--dsw-alias-label-primary, #1f1f1f) 45%, transparent); outline-offset: -2px; }
.missions-repo-name { display: flex; align-items: center; gap: 0; min-width: 0; font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 12px; font-weight: 550; }
.missions-repo-name-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.missions-repo-kind { flex: none; margin-left: 7px; padding: 0 4px; border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.12)); border-radius: 4px; color: var(--dsw-alias-label-tertiary, #7a7168); font-size: 8.5px; letter-spacing: .06em; text-transform: uppercase; vertical-align: 1px; }
.missions-repo-branch { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--dsw-alias-label-secondary, #4a4a4a); font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 10.5px; }
.missions-repo-state { justify-self: start; padding: 1px 7px; border-radius: 9px; background: color-mix(in srgb, currentColor 9%, transparent); color: var(--dsw-alias-label-tertiary, #7a7168); font-size: 10px; white-space: nowrap; }
.missions-repo-state[data-dirty="true"] { color: var(--dsw-alias-label-primary, #1f1f1f); font-weight: 600; }
.missions-repo-state[data-error="true"] { color: #cf222e; font-weight: 600; }
.missions-repo-commit { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; }
.missions-repo-age { justify-self: end; color: var(--dsw-alias-label-tertiary, #7a7168); font-size: 10.5px; font-variant-numeric: tabular-nums; white-space: nowrap; }
.missions-repos-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.missions-repos-headtools { display: flex; align-items: center; gap: 10px; min-width: 0; }
.missions-cleanup:disabled { opacity: .55; cursor: default; }
.missions-repo-menu-anchor { position: relative; flex: none; display: inline-flex; align-items: center; }
.missions-repo-menu { display: inline-flex; align-items: center; justify-content: center; width: 27px; height: 27px; padding: 0; border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.12)); border-radius: 7px; background: transparent; color: var(--dsw-alias-label-secondary, #4a4a4a); font: inherit; font-size: 14px; line-height: 1; cursor: pointer; }
.missions-repo-menu:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(0,0,0,.05)); color: var(--dsw-alias-label-primary, #1f1f1f); }
.missions-repo-menu:disabled { opacity: .55; cursor: default; }
.missions-confirm-paragraph { white-space: pre-line; }
.missions-confirm-list { margin: 8px 0 0; padding-left: 18px; font-size: 11.5px; line-height: 1.5; }
.missions-confirm-list code { font-family: var(--dsw-font-mono, ui-monospace, monospace); }
.missions-repos-filters { margin: 0 0 10px; }
.missions-repos-total { color: var(--dsw-alias-label-primary, #1f1f1f); font-size: 12px; font-weight: 600; }
.missions-repos-root { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--dsw-alias-label-tertiary, #7a7168); font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 10.5px; }
.missions-repos-gesture { margin: 0 0 10px; padding: 8px 10px; border: 1px solid color-mix(in srgb, var(--dsw-alias-label-primary, #1f1f1f) 14%, transparent); border-radius: 6px; background: color-mix(in srgb, var(--dsw-alias-label-primary, #1f1f1f) 4%, transparent); color: var(--dsw-alias-label-primary, #1f1f1f); font-size: 12px; line-height: 1.45; }
.missions-repos-gesture.is-done { border-color: color-mix(in srgb, #1a7f37 32%, transparent); background: color-mix(in srgb, #1a7f37 8%, transparent); }
.missions-repos-gesture.is-partial { border-color: color-mix(in srgb, #bf8700 40%, transparent); background: color-mix(in srgb, #bf8700 10%, transparent); }
.missions-repos-gesture.is-error { border-color: color-mix(in srgb, #cf222e 35%, transparent); background: color-mix(in srgb, #cf222e 8%, transparent); }
.missions-repos-note { margin: 12px 2px 0; color: var(--dsw-alias-label-tertiary, #7a7168); font-size: 11.5px; line-height: 1.5; }
.missions-repos-error { margin: 14px 0 0; padding: 10px 12px; border: 1px solid color-mix(in srgb, #cf222e 35%, transparent); border-radius: 6px; background: color-mix(in srgb, #cf222e 8%, transparent); color: var(--dsw-alias-label-primary, #1f1f1f); font-size: 12px; }
.missions-drawer-section { display: grid; gap: 9px; }
.missions-drawer-section-title { margin: 0; color: var(--dsw-alias-label-tertiary, #7a7168); font-size: 9.5px; font-weight: 600; letter-spacing: .07em; text-transform: uppercase; }

/* Repository drawer: two sections behind two tabs — the repository, and one
   branch's history. */
.missions-repo-tabs { display: flex; gap: 18px; border-bottom: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.10)); }
.missions-repo-tab { height: 30px; padding: 0; border: 0; border-bottom: 2px solid transparent; background: none; color: var(--dsw-alias-label-tertiary, #7a7168); font: inherit; font-size: 11.5px; cursor: pointer; }
.missions-repo-tab:hover { color: var(--dsw-alias-label-primary, #1f1f1f); }
.missions-repo-tab[aria-selected="true"] { border-bottom-color: var(--dsw-alias-label-primary, #1f1f1f); color: var(--dsw-alias-label-primary, #1f1f1f); font-weight: 600; }
.missions-history { display: flex; flex-direction: column; gap: 12px; min-height: 0; }
.missions-history-bar { display: flex; align-items: center; gap: 10px; }
.missions-history-branch { min-width: 0; max-width: 62%; height: 26px; padding: 0 22px 0 7px; border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.14)); border-radius: 6px; background-color: transparent; background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 10 6'%3E%3Cpath d='M1 1l4 4 4-4' fill='none' stroke='%237a7168' stroke-width='1.4' stroke-linecap='round'/%3E%3C/svg%3E"); background-repeat: no-repeat; background-position: right 7px center; background-size: 9px; appearance: none; -webkit-appearance: none; color: var(--dsw-alias-label-secondary, #4a4a4a); font: inherit; font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 11px; }
.missions-history-total { min-width: 0; margin-left: auto; overflow: hidden; color: var(--dsw-alias-label-tertiary, #7a7168); font-size: 10.5px; font-variant-numeric: tabular-nums; text-overflow: ellipsis; white-space: nowrap; }
.missions-history-lines { display: grid; gap: 7px; margin: 0; padding: 0; list-style: none; }
.missions-history-commit { display: grid; grid-template-columns: 58px 44px minmax(0, 1fr); gap: 8px; align-items: baseline; font-size: 11.5px; }
.missions-history-hash { color: var(--dsw-alias-label-tertiary, #7a7168); font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 10.5px; }
.missions-history-age { color: var(--dsw-alias-label-tertiary, #7a7168); font-size: 10.5px; font-variant-numeric: tabular-nums; }
.missions-history-subject { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.missions-history-more { align-self: flex-start; width: auto; }
.missions-usage { display: flex; flex-direction: column; gap: 16px; }
.missions-usage-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 12px; }
.missions-usage-total { color: var(--dsw-alias-label-primary, #1f1f1f); font-size: 13px; font-weight: 600; font-variant-numeric: tabular-nums; }
.missions-usage-window { color: var(--dsw-alias-label-tertiary, #7a7168); font-size: 11px; font-variant-numeric: tabular-nums; }
.missions-usage-head .missions-btn { margin-left: auto; width: auto; }
.missions-usage-note { margin: 0; color: var(--dsw-alias-label-tertiary, #7a7168); font-size: 11px; line-height: 1.5; }
.missions-usage-section { display: flex; flex-direction: column; gap: 8px; }
.missions-usage-title { margin: 0; color: var(--dsw-alias-label-tertiary, #7a7168); font-size: 9.5px; font-weight: 650; letter-spacing: .08em; text-transform: uppercase; }
.missions-usage-rows, .missions-usage-top { display: grid; gap: 2px; margin: 0; padding: 0; list-style: none; }
.missions-usage-row, .missions-usage-top-item { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 8px; padding: 5px 0; border-bottom: 1px solid color-mix(in srgb, currentColor 7%, transparent); }
.missions-usage-row:last-child, .missions-usage-top-item:last-child { border-bottom: none; }
.missions-usage-rank { flex: none; width: 14px; color: var(--dsw-alias-label-tertiary, #7a7168); font-size: 10px; font-variant-numeric: tabular-nums; }
.missions-usage-label { flex: 1 1 auto; min-width: 0; overflow: hidden; color: var(--dsw-alias-label-primary, #1f1f1f); font-size: 11.5px; text-overflow: ellipsis; white-space: nowrap; }
.missions-usage-count { flex: none; color: var(--dsw-alias-label-primary, #1f1f1f); font-size: 11.5px; font-weight: 600; font-variant-numeric: tabular-nums; }
.missions-usage-when { flex: none; min-width: 42px; color: var(--dsw-alias-label-tertiary, #7a7168); font-size: 10px; font-variant-numeric: tabular-nums; text-align: right; }
.missions-usage-verdict { flex: none; padding: 1px 7px; border-radius: 999px; font-size: 9.5px; font-weight: 600; white-space: nowrap; }
.missions-usage-verdict--grow { background: color-mix(in srgb, #1f883d 15%, transparent); color: #116329; }
.missions-usage-verdict--keep { background: color-mix(in srgb, #0969da 12%, transparent); color: #0a4e9e; }
.missions-usage-verdict--improve { background: color-mix(in srgb, #bf8700 18%, transparent); color: #7d4e00; }
.missions-usage-verdict--remove { background: color-mix(in srgb, #cf222e 13%, transparent); color: #a40e26; }
.missions-usage-verdict--none { background: color-mix(in srgb, currentColor 7%, transparent); color: var(--dsw-alias-label-tertiary, #7a7168); }
.missions-usage-values { flex: 1 1 100%; display: flex; flex-wrap: wrap; gap: 4px; }
.missions-usage-value { padding: 0 6px; border-radius: 4px; background: color-mix(in srgb, currentColor 7%, transparent); color: var(--dsw-alias-label-secondary, #4a4a4a); font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 10px; }
.missions-usage-empty { display: grid; gap: 6px; padding: 26px 0; }
.missions-usage-empty p { margin: 0; }
.missions-usage-empty-hint { color: var(--dsw-alias-label-tertiary, #7a7168); font-size: 11px; }
/* The outline: a field and a two-level tree, one column, full width. */
.missions-tree-view { display: flex; flex-direction: column; min-width: 0; flex: 1 1 auto; }
.missions-toolbar-label { margin-right: auto; color: var(--dsw-alias-label-tertiary, #7a7168); font-size: 11px; font-weight: 600; letter-spacing: .04em; text-transform: uppercase; }
.missions-workbench { display: grid; grid-template-columns: minmax(0, 1fr); min-width: 0; flex: 1 1 auto; border-top: 1px solid var(--dsw-alias-border-l1, rgba(0,0,0,.08)); }
.missions-wb-column { display: flex; flex-direction: column; min-width: 0; }
.missions-wb-field { display: flex; align-items: center; gap: 7px; padding: 10px 14px 6px; }
.missions-wb-filters { padding: 0 14px 9px; }
.missions-wb-kbd { flex: none; padding: 1px 5px; border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.14)); border-radius: 4px; color: var(--dsw-alias-label-tertiary, #7a7168); font-family: var(--dsw-font-mono, ui-monospace, Menlo, monospace); font-size: 9.5px; line-height: 1.4; }
.missions-wb-input { flex: 1 1 auto; min-width: 0; height: 26px; border: none; outline: none; background: none; color: var(--dsw-alias-label-primary, #1f1f1f); font: inherit; font-size: 12.5px; }
.missions-wb-input::placeholder { color: var(--dsw-alias-label-tertiary, #7a7168); }
.missions-wb-count { flex: none; color: var(--dsw-alias-label-tertiary, #7a7168); font-size: 10.5px; font-variant-numeric: tabular-nums; white-space: nowrap; }
.missions-wb-count[data-query="true"] { color: var(--dsw-alias-label-secondary, #4a4a4a); font-weight: 600; }
.missions-band { display: flex; flex-wrap: wrap; align-items: center; gap: 5px 10px; padding: 0 14px 9px; }
.missions-band-track { display: flex; flex: 1 1 180px; gap: 2px; min-width: 0; }
.missions-band-seg { display: inline-flex; flex: 0 1 auto; align-items: center; justify-content: center; gap: 4px; min-width: 16px; height: 15px; padding: 0 4px; border: none; border-radius: 2.5px; color: #ffffff; font: inherit; font-size: 8.5px; font-weight: 650; overflow: hidden; cursor: pointer; }
.missions-band-seg[data-state="to-refine"] { background: #8250df; }
.missions-band-seg[data-state="ready"] { background: #1a7f37; }
.missions-band-seg[data-state="in-progress"] { background: #bf8700; }
.missions-band-seg[data-state="in-review"] { background: #0969da; }
.missions-band-seg[data-state="ready-for-prod"] { background: #0e7c86; }
.missions-band-seg[data-state="done"] { background: #57606a; }
.missions-band-seg[data-active="false"] { opacity: .4; }
.missions-band-seg[data-active="true"] { box-shadow: inset 0 0 0 1px rgba(255,255,255,.9), 0 0 0 1px rgba(0,0,0,.16); }
.missions-band-name, .missions-band-n { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.missions-band-n { flex: none; opacity: .85; font-variant-numeric: tabular-nums; }
/* The scrollport starts flush with the tree: the 2px of air above the first
   row lives outside it, so a scrolling row cannot show through a strip above
   the pinned band. */
.missions-wb-tree { min-height: 140px; max-height: 62vh; overflow: auto; margin-top: 2px; padding: 0 6px 10px; }
.missions-wb-group { display: flex; flex-direction: column; }
.missions-wb-rows, .missions-wb-actions { display: flex; flex-direction: column; margin: 0; padding: 0; list-style: none; }
.missions-wb-row { min-width: 0; }
/* The pinned rows hold the top of the scrollport: the list keeps them in
   sight while the rest of the tree scrolls under them. The band brings its
   own air, a stronger rule and a soft edge, so it reads as a section of its
   own instead of one more row. */
.missions-wb-pins { position: sticky; top: 0; z-index: 2; padding-bottom: 8px; background: var(--dsw-alias-bg-base, #fbfaf8); border-bottom: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.16)); box-shadow: 0 8px 10px -10px rgba(0,0,0,.35); }
.missions-wb-actions { padding: 2px 0 6px; }
.missions-wb-actions-head { display: block; padding: 6px 8px 3px 10px; color: var(--dsw-alias-label-tertiary, #7a7168); font-size: 9px; font-weight: 650; letter-spacing: .08em; text-transform: uppercase; }
.missions-wb-action { display: flex; align-items: center; width: calc(100% - 12px); margin: 0 6px; height: 24px; padding: 0 8px; border: none; border-radius: 5px; background: none; color: var(--dsw-alias-label-primary, #1f1f1f); font: inherit; font-size: 11.5px; text-align: left; cursor: pointer; }
.missions-wb-action:hover, .missions-wb-action[aria-selected="true"] { background: var(--dsw-alias-bg-layer-2, rgba(0,0,0,.05)); }
.missions-tree-row { box-sizing: border-box; display: flex; flex-wrap: wrap; align-items: center; gap: 0 6px; min-height: 38px; margin-left: 12px; padding: 3px 8px; border-radius: 5px; cursor: pointer; }
.missions-wb-row + .missions-wb-row > .missions-tree-row { border-top: 1px solid var(--dsw-alias-border-l1, rgba(0,0,0,.08)); }
.missions-tree-row:hover { background: var(--dsw-alias-bg-layer-2, rgba(0,0,0,.04)); }
.missions-tree-row[data-selected="true"] { background: var(--dsw-alias-bg-layer-2, rgba(0,0,0,.07)); }
.missions-tree-prio { flex: none; display: inline-flex; width: 14px; }
.missions-tree-pin { flex: none; color: var(--dsw-alias-label-secondary, #4a4a4a); }
.missions-tree-key { flex: none; width: 48px; color: var(--dsw-alias-label-tertiary, #7a7168); font-family: var(--dsw-font-mono, ui-monospace, Menlo, monospace); font-size: 9.5px; }
.missions-tree-epic-ref { flex: none; width: 52px; overflow: hidden; color: var(--dsw-alias-label-tertiary, #7a7168); font-family: var(--dsw-font-mono, ui-monospace, Menlo, monospace); font-size: 9.5px; text-overflow: ellipsis; white-space: nowrap; }
.missions-tree-title { flex: 1 1 auto; min-width: 0; overflow: hidden; color: var(--dsw-alias-label-primary, #1f1f1f); font-size: 11.5px; text-overflow: ellipsis; white-space: nowrap; }
.missions-tree-blocked { flex: none; padding: 0 5px; border-radius: 999px; background: color-mix(in srgb, #cf222e 12%, transparent); color: #a40e26; font-size: 9px; font-weight: 600; }
.missions-tree-age { flex: none; color: var(--dsw-alias-label-tertiary, #7a7168); font-size: 9.5px; font-variant-numeric: tabular-nums; white-space: nowrap; }
.missions-tree-points { flex: none; color: var(--dsw-alias-label-tertiary, #7a7168); font-size: 9.5px; font-variant-numeric: tabular-nums; white-space: nowrap; }
.missions-tree-anchors { flex: 1 1 100%; display: flex; flex-direction: column; gap: 1px; padding: 1px 0 2px 60px; }
.missions-tree-anchor { display: flex; align-items: baseline; gap: 5px; min-width: 0; color: var(--dsw-alias-label-secondary, #4a4a4a); font-size: 10px; }
.missions-tree-anchor-mark { flex: none; width: 9px; color: var(--dsw-alias-label-tertiary, #7a7168); }
.missions-tree-anchor-text { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.missions-tree-anchor-count { flex: none; color: var(--dsw-alias-label-tertiary, #7a7168); font-size: 9px; font-variant-numeric: tabular-nums; white-space: nowrap; }
.missions-tree-overflow { flex: 1 1 100%; padding-left: 60px; color: var(--dsw-alias-label-tertiary, #7a7168); font-family: var(--dsw-font-mono, ui-monospace, Menlo, monospace); font-size: 10px; font-weight: 700; }
.missions-wb-empty, .missions-wb-failed { margin: 0; padding: 12px 14px; color: var(--dsw-alias-label-tertiary, #7a7168); font-size: 11.5px; }
.missions-wb-foot { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; padding: 7px 14px; border-top: 1px solid var(--dsw-alias-border-l1, rgba(0,0,0,.08)); color: var(--dsw-alias-label-tertiary, #7a7168); font-size: 10px; font-variant-numeric: tabular-nums; }
.missions-wb-foot-note { text-transform: uppercase; letter-spacing: .06em; }
@media (max-width: 860px) {
  .missions-tree-anchors, .missions-tree-overflow { padding-left: 12px; }
}
@media (max-width: 900px) {
  .missions-tree-points { font-size: 9px; }
}
@media (max-width: 720px) {
  .missions-wb-field { padding: 8px 10px 4px; }
  .missions-band { padding: 0 10px 8px; }
  .missions-wb-tree { padding: 0 2px 8px; }
  .missions-tree-row { margin-left: 8px; padding: 3px 6px; }
  .missions-tree-key { width: 44px; }
}
@media (max-width: 860px) {
  .missions-repo-grid { grid-template-columns: minmax(0, 1.1fr) minmax(0, .9fr) 78px 52px; }
  .missions-col-commit { display: none; }
  .missions-repo-headmain { width: 74px; }
  .missions-repo-main-slot { width: 74px; }
  .missions-repo-main, .missions-repo-push, .missions-repo-remove { width: 22px; height: 22px; }
}
@media (max-width: 900px) {
  .wf-layout { grid-template-columns: minmax(0, 1fr); }
  .wf-list { grid-template-columns: repeat(auto-fill, minmax(200px, 1fr)); }
}
@media (max-width: 640px) {
  .wf-toolbar { align-items: flex-start; }
  .wf-list { grid-template-columns: minmax(0, 1fr); }
}
/* The outline dressed in paper: the same rows, ink and rules. */
.missions-panel[data-skin="paper"] .missions-toolbar-label { color: var(--skin-ink-3); font-family: var(--skin-mono); font-size: 10px; letter-spacing: .1em; }
.missions-panel[data-skin="paper"] .missions-workbench { border-top: 1.5px solid var(--skin-ink); }
.missions-panel[data-skin="paper"] .missions-wb-kbd { border: 1.5px solid var(--skin-ink); border-radius: 5px; background: var(--skin-page-2); color: var(--skin-ink-2); }
.missions-panel[data-skin="paper"] .missions-wb-input { color: var(--skin-ink); font-family: var(--skin-display); }
.missions-panel[data-skin="paper"] .missions-wb-count { color: var(--skin-ink-3); font-family: var(--skin-mono); }
.missions-panel[data-skin="paper"] .missions-band-seg { border: 1px solid var(--skin-ink); border-radius: 3px; }
.missions-panel[data-skin="paper"] .missions-wb-pins { background: var(--skin-page); border-bottom: 1.5px solid var(--skin-ink); box-shadow: none; }
.missions-panel[data-skin="paper"] .missions-tree-row:hover { background: color-mix(in srgb, var(--skin-accent) 14%, var(--skin-page)); }
.missions-panel[data-skin="paper"] .missions-tree-row[data-selected="true"] { background: var(--skin-page-3); }
.missions-panel[data-skin="paper"] .missions-tree-epic-ref, .missions-panel[data-skin="paper"] .missions-tree-key { color: var(--skin-accent-strong); font-family: var(--skin-mono); }
.missions-panel[data-skin="paper"] .missions-tree-title { color: var(--skin-ink); }
.missions-panel[data-skin="paper"] .missions-tree-age, .missions-panel[data-skin="paper"] .missions-tree-points, .missions-panel[data-skin="paper"] .missions-tree-anchor-count { color: var(--skin-ink-3); }
.missions-panel[data-skin="paper"] .missions-tree-anchor { color: var(--skin-ink-2); }
.missions-panel[data-skin="paper"] .missions-tree-anchor-mark { color: var(--skin-ink-3); }
.missions-panel[data-skin="paper"] .missions-tree-blocked { background: var(--skin-danger-strong); color: var(--skin-page); }
.missions-panel[data-skin="paper"] .missions-tree-overflow { color: var(--skin-ink-3); }
.missions-panel[data-skin="paper"] .missions-wb-action { color: var(--skin-ink); font-family: var(--skin-display); }
.missions-panel[data-skin="paper"] .missions-wb-action:hover, .missions-panel[data-skin="paper"] .missions-wb-action[aria-selected="true"] { background: color-mix(in srgb, var(--skin-accent) 16%, var(--skin-page)); }
.missions-panel[data-skin="paper"] .missions-wb-actions-head { color: var(--skin-ink-3); font-family: var(--skin-mono); }
.missions-panel[data-skin="paper"] .missions-wb-foot { border-top: 1px solid var(--skin-line); color: var(--skin-ink-3); font-family: var(--skin-mono); }

@container (max-width: 560px) {
  .wf-layout { grid-template-columns: minmax(0, 1fr); }
  .wf-list { grid-template-columns: minmax(0, 1fr); }
  .wf-prop code, .wf-pick-title { overflow-wrap: anywhere; }
}

@container (max-width: 820px) {
  .pb-path-layout { grid-template-columns: minmax(0, 1fr); gap: 12px; }
  .pb-path { display: flex; gap: 10px; overflow: hidden; }
  .pb-path-kicker { display: none; }
  .pb-steps { flex-direction: row; flex-wrap: wrap; gap: 6px; flex: 1; min-width: 0; }
  .pb-path-support { margin: 0; padding: 0; border: 0; display: flex; }
  .pb-step { display: flex; align-items: center; gap: 7px; width: auto; padding: 5px 9px 5px 6px; border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.10)); border-radius: 999px; flex: 0 1 auto; min-width: 0; }
  .pb-step:not(:last-child)::after { display: none; }
  .pb-step-num { width: 19px; height: 19px; font-size: 9px; background: transparent; }
  .pb-step-name { font-size: 11.5px; }
  .pb-step-states, .pb-step-lines { display: none; }
  .pb-page-head { flex-direction: column; gap: 10px; }
  .pb-page-actions { align-self: flex-start; justify-content: flex-start; padding-top: 0; }
}

/* Tasks: the tab keeps the Missions layout — a searchable list column and a
   detail drawer. The line shows only its reference and its title; every field
   and every gesture lives in the drawer. */
.missions-tasks-toolbar { display: flex; align-items: center; gap: 8px; padding: 8px 0 10px; }
.missions-tasks-toolbar .missions-wb-field { flex: 1 1 auto; min-width: 0; padding: 0; }
.missions-tasks-new { flex: none; height: 28px; padding: 0 10px; }
.missions-tasks-form { display: grid; grid-template-columns: minmax(0, 1fr); grid-template-areas: "title" "priority" "due" "description"; gap: 8px; align-items: center; }
.missions-tasks-input--title { grid-area: title; }
.missions-tasks-select { grid-area: priority; }
.missions-tasks-input--due { grid-area: due; }
.missions-tasks-input, .missions-tasks-select { height: 30px; min-width: 0; padding: 0 9px; border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.12)); border-radius: 7px; background: var(--dsw-alias-bg-layer-1, #ffffff); color: var(--dsw-alias-label-primary, #1f1f1f); font: inherit; font-size: 12px; }
.missions-tasks-input--description { grid-area: description; height: auto; min-height: 84px; padding: 6px 9px; line-height: 1.45; resize: vertical; }
.missions-tasks-input:focus-visible, .missions-tasks-select:focus-visible { outline: 2px solid color-mix(in srgb, var(--dsw-alias-label-primary, #1f1f1f) 45%, transparent); outline-offset: 1px; }
.missions-tasks-submit, .missions-tasks-cancel { justify-self: start; }
.missions-tasks-status { margin: 0 0 10px; color: var(--dsw-alias-label-secondary, #4a4a4a); font-size: 12px; }
.missions-tasks-errors { margin: 0 0 12px; padding: 9px 12px; border: 1px solid color-mix(in srgb, var(--dsw-alias-label-danger, #b42318) 40%, transparent); border-radius: 8px; }
.missions-tasks-error { margin: 0; color: var(--dsw-alias-label-danger, #b42318); font-size: 12px; }
.missions-tasks-error + .missions-tasks-error { margin-top: 4px; }
.missions-tasks-empty { padding: 16px 2px 4px; }
.missions-tasks-empty p { margin: 0; font-size: 12.5px; }
.missions-tasks-empty .missions-tasks-empty-hint { margin-top: 4px; color: var(--dsw-alias-label-tertiary, #7a7168); }
.missions-tasks-list { list-style: none; margin: 0; padding: 0; }
.missions-task { border-bottom: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.08)); }
.missions-task:last-child { border-bottom: 0; }
.missions-task-row { display: grid; grid-template-columns: auto minmax(0, 1fr); align-items: baseline; gap: 10px; width: 100%; padding: 7px 4px; border: 0; border-radius: 5px; background: none; color: inherit; font: inherit; text-align: left; cursor: pointer; }
.missions-task-row:hover { background: color-mix(in srgb, var(--dsw-alias-label-primary, #1f1f1f) 5%, transparent); }
.missions-task-row:focus-visible { outline: 2px solid color-mix(in srgb, #0969da 78%, transparent); outline-offset: -2px; }
.missions-task-row[aria-selected="true"] { background: color-mix(in srgb, var(--dsw-alias-label-primary, #1f1f1f) 8%, transparent); }
.missions-task-row[data-open="true"] { box-shadow: inset 2px 0 0 var(--dsw-alias-label-primary, #1f1f1f); }
.missions-task-ref { font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 10.5px; color: var(--dsw-alias-label-tertiary, #7a7168); }
.missions-task-title { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12.5px; }
.missions-task--done .missions-task-title { color: var(--dsw-alias-label-tertiary, #7a7168); text-decoration: line-through; }
.missions-task-detail-text { margin: 0; padding: 9px 10px; border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.08)); border-radius: 6px; background: var(--dsw-alias-bg-layer-1, #ffffff); color: var(--dsw-alias-label-secondary, #5c534b); font-size: 12px; line-height: 1.5; white-space: pre-wrap; overflow-wrap: anywhere; }
@media (max-width: 860px) {
  .missions-tasks-toolbar { flex-wrap: wrap; }
}
`

    const HERO_MOTES = {
      count: 9,
      period: 9,
      left: { base: 6, step: 31, span: 74 },
      bottom: { base: 6, step: 23, span: 44 },
      delay: { step: 1.7, decimals: 2 },
    }

    const THEME_CSS = `
/* Theme picker: unchanged in the default panel, paper-and-ink in the manga theme. */
.missions-theme { position: relative; display: inline-flex; align-items: center; gap: 7px; height: 30px; padding: 0 22px 0 9px; border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.12)); border-radius: 8px; background: var(--dsw-alias-bg-layer-1, #ffffff); color: var(--dsw-alias-label-secondary, #4a4a4a); font-size: 11.5px; cursor: pointer; }
.missions-theme:focus-within { outline: 2px solid color-mix(in srgb, var(--dsw-alias-label-primary, #1f1f1f) 45%, transparent); outline-offset: 1px; }
.missions-theme-label { flex: none; color: var(--dsw-alias-label-tertiary, #7a7168); font-size: 9px; letter-spacing: .08em; text-transform: uppercase; }
.missions-theme-value { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--dsw-alias-label-primary, #1f1f1f); font-weight: 600; }
.missions-theme svg { flex: none; color: var(--dsw-alias-label-tertiary, #7a7168); }
.missions-theme select { position: absolute; inset: 0; width: 100%; height: 100%; opacity: 0; cursor: pointer; }

/* Illustrated skin: one structure, per-theme tokens.
   Naruto theme. */
.missions-panel[data-skin="paper"][data-theme="manga"] {
  --skin-page: #fbf4e6; --skin-page-2: #fffaf0; --skin-page-3: #f3e7d3;
  --skin-ink: #2c2621; --skin-ink-2: #5e554b; --skin-ink-3: #756b60;
  --skin-line: #ddccb2; --skin-line-strong: #c8b69a; --skin-shadow: #d9c6a8;
  --skin-accent: #f2a26f; --skin-accent-strong: #a85526;
  --skin-good: #aec7a7; --skin-good-strong: #4f6d53;
  --skin-info: #a9c8db; --skin-info-strong: #4f7488;
  --skin-alt: #8fbfae; --skin-alt-strong: #3f6b66;
  --skin-quiet: #cdbcdd; --skin-quiet-strong: #6d5587;
  --skin-warn: #f3d38c; --skin-danger: #e88a7d; --skin-danger-strong: #a8453a;
  --skin-display: "Avenir Next", "Futura", ui-rounded, "Trebuchet MS", sans-serif;
  --skin-mono: ui-monospace, SFMono-Regular, Menlo, monospace;
  --skin-grain: rgba(44, 38, 33, .07);
  --skin-accent-ink: #2c2621;
  --skin-warn-ink: #8a6a1f; --skin-attention: #8a5a00;
  --skin-select-arrow: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 10 6'%3E%3Cpath d='M1 1l4 4 4-4' fill='none' stroke='%23201b17' stroke-width='1.6' stroke-linecap='round'/%3E%3C/svg%3E");
  --skin-hero-fade: linear-gradient(90deg, var(--skin-page) 0%, var(--skin-page) 30%, color-mix(in srgb, var(--skin-page) 88%, transparent) 44%, transparent 64%);
  --skin-hero-wash: linear-gradient(165deg, rgba(242,162,111,.16), rgba(251,244,230,.16) 55%, rgba(169,200,219,.12));
  background: var(--skin-page); color: var(--skin-ink); font-size: 12.5px; line-height: 1.45;
  container-type: inline-size;
}
:root[data-ds-dark-theme] .missions-panel[data-skin="paper"][data-theme="manga"],
body[data-ds-dark-theme] .missions-panel[data-skin="paper"][data-theme="manga"] {
  --skin-page: #1e2330; --skin-page-2: #252c3b; --skin-page-3: #2d3547;
  --skin-ink: #f5ecdf; --skin-ink-2: #cfc4b5; --skin-ink-3: #a89d8f;
  --skin-line: #3d4659; --skin-line-strong: #566176; --skin-shadow: #0f1420;
  --skin-grain: rgba(245, 236, 223, .075);
  --skin-attention: #e3b341; --skin-accent-ink: #2c2621;
}

:root[data-ds-dark-theme] .missions-panel[data-skin="paper"] .missions-hero-frame,
body[data-ds-dark-theme] .missions-panel[data-skin="paper"] .missions-hero-frame { filter: saturate(.45) brightness(.55) contrast(1.02); }
:root[data-ds-dark-theme] .missions-panel[data-skin="paper"] .missions-tab-count,
:root[data-ds-dark-theme] .missions-panel[data-skin="paper"] .missions-title-mark,
:root[data-ds-dark-theme] .missions-panel[data-skin="paper"] .missions-drawer::before,
body[data-ds-dark-theme] .missions-panel[data-skin="paper"] .missions-tab-count,
body[data-ds-dark-theme] .missions-panel[data-skin="paper"] .missions-title-mark,
body[data-ds-dark-theme] .missions-panel[data-skin="paper"] .missions-drawer::before { color: var(--skin-accent-ink); }
:root[data-ds-dark-theme] .missions-panel[data-skin="paper"] .missions-declare-note--error,
body[data-ds-dark-theme] .missions-panel[data-skin="paper"] .missions-declare-note--error,
:root[data-ds-dark-theme] .missions-panel[data-skin="paper"] .missions-tolgee-note--error,
body[data-ds-dark-theme] .missions-panel[data-skin="paper"] .missions-tolgee-note--error { color: var(--skin-danger); }

/* The select, in the themed header. */
.missions-panel[data-skin="paper"] .missions-theme { border: 1.5px solid var(--skin-ink); border-radius: 8px; background: var(--skin-page-2); box-shadow: 2px 2px 0 var(--skin-shadow); color: var(--skin-ink); }
.missions-panel[data-skin="paper"] .missions-theme-label { color: var(--skin-ink-3); }
.missions-panel[data-skin="paper"] .missions-theme-value { color: var(--skin-ink); }
.missions-panel[data-skin="paper"] .missions-theme svg { color: var(--skin-ink-3); }
.missions-panel[data-skin="paper"] .missions-btn { height: 29px; padding: 0 10px; border: 1.5px solid var(--skin-ink); border-radius: 8px; background: var(--skin-page-2); box-shadow: 2px 2px 0 var(--skin-shadow); color: var(--skin-ink); font-size: 11px; }
.missions-panel[data-skin="paper"] .missions-btn:hover { background: var(--skin-page-3); color: var(--skin-ink); }
.missions-panel[data-skin="paper"] .missions-icon-btn { border: 1.5px solid var(--skin-ink); border-radius: 8px; background: var(--skin-page-2); box-shadow: 1px 1px 0 var(--skin-shadow); color: var(--skin-ink); }
.missions-panel[data-skin="paper"] .missions-batch-btn { border: 1.5px solid var(--skin-ink); border-radius: 8px; background: var(--skin-page-2); box-shadow: 1px 1px 0 var(--skin-shadow); color: var(--skin-ink); }
.missions-panel[data-skin="paper"] .missions-batch-btn:hover { background: var(--skin-page-3); color: var(--skin-ink); }
.missions-panel[data-skin="paper"] .missions-batch-btn--armed { border-color: var(--skin-ink); background: var(--skin-ink); color: var(--skin-page-1); box-shadow: none; }
.missions-panel[data-skin="paper"] .missions-icon-btn:hover { background: var(--skin-page-3); color: var(--skin-ink); }
:root[data-ds-dark-theme] .missions-panel[data-skin="paper"] .missions-icon-btn,
body[data-ds-dark-theme] .missions-panel[data-skin="paper"] .missions-icon-btn { background: var(--skin-page-2); box-shadow: 2px 2px 0 var(--skin-shadow); }
.missions-panel[data-skin="paper"] .missions-retry { border: 1.5px solid var(--skin-danger-strong); border-radius: 8px; background: color-mix(in srgb, var(--skin-danger) 20%, var(--skin-page-2)); box-shadow: 1px 1px 0 var(--skin-shadow); color: var(--skin-ink); font-family: var(--skin-display); }

/* Hero: the photograph, the paper wash, the portrait and the speech bubble. */
.missions-panel[data-skin="paper"] .missions-hero { position: relative; flex: none; height: 172px; overflow: hidden; border-bottom: 1.5px solid var(--skin-ink); background: var(--skin-page); }
.missions-panel[data-skin="paper"] .missions-hero-frame { position: absolute; inset: 9px 9px 0; z-index: 0; box-sizing: border-box; width: calc(100% - 18px); height: calc(100% - 7.5px); overflow: hidden; border: 1.5px solid var(--skin-ink); border-radius: 6px; filter: saturate(.62) contrast(1) brightness(1.08); }
.missions-panel[data-skin="paper"] .missions-hero-frame::before { content: ""; position: absolute; top: -8%; bottom: -8%; left: 0; width: 200%; z-index: 2; background-image: radial-gradient(closest-side at 50% 66%, rgba(255,255,255,.42), rgba(255,255,255,0) 70%), radial-gradient(closest-side at 50% 30%, rgba(255,255,255,.26), rgba(255,255,255,0) 72%); background-size: 50% 100%, 25% 100%; background-repeat: repeat-x; mix-blend-mode: screen; opacity: .5; -webkit-mask-image: linear-gradient(#000 0 62%, rgba(0,0,0,0) 92%); mask-image: linear-gradient(#000 0 62%, rgba(0,0,0,0) 92%); animation: missions-hero-mist 60s linear infinite; }
.missions-panel[data-skin="paper"] .missions-hero-frame::after { content: ""; position: absolute; inset: 0; z-index: 3; pointer-events: none; background: linear-gradient(100deg, rgba(255,255,255,0) 38%, rgba(255,246,224,.5) 50%, rgba(255,255,255,0) 62%); mix-blend-mode: screen; animation: missions-hero-sweep 12s linear infinite; }
.missions-panel[data-skin="paper"] .missions-hero-photo { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; object-position: 50% 54%; transform-origin: center; --hero-scale: 1.12; --hero-pan: 4%; transform: scale(var(--hero-scale)); animation: missions-hero-drift 14s ease-in-out infinite alternate; }
.missions-panel[data-skin="paper"] .missions-hero-air { position: absolute; inset: 9px 9px 0; z-index: 2; overflow: hidden; border-radius: 6px; pointer-events: none; }
.missions-panel[data-skin="paper"] .missions-hero-air i { position: absolute; width: 3px; height: 3px; background: rgb(255 249 235 / .82); opacity: 0; animation: missions-hero-mote 9s linear infinite; }
.missions-panel[data-skin="paper"] .missions-hero::before { content: ""; position: absolute; inset: 9px 9px 0; z-index: 1; border-radius: 6px; background-image: radial-gradient(var(--skin-ink) 1px, transparent 1.15px); background-size: 5px 5px; opacity: .2; mix-blend-mode: multiply; pointer-events: none; }
.missions-panel[data-skin="paper"] .missions-hero::after { content: ""; position: absolute; inset: 9px 9px 0; z-index: 2; border-radius: 6px; pointer-events: none; background: var(--skin-hero-fade), var(--skin-hero-wash); }
.missions-panel[data-skin="paper"] .missions-hero-avatar { position: absolute; z-index: 3; right: 21px; bottom: 10.5px; width: 112px; height: 112px; border-radius: 50%; overflow: hidden; border: 3px solid var(--skin-page); background: var(--skin-page-2); box-shadow: 0 0 0 1.5px var(--skin-ink), 4px 4px 0 var(--skin-shadow); }
.missions-panel[data-skin="paper"] .missions-hero-avatar img { width: 100%; height: 100%; object-fit: cover; display: block; }
.missions-panel[data-skin="paper"] .missions-hero-bubble { position: absolute; z-index: 3; right: 149px; bottom: 69.5px; display: flex; flex-direction: column; gap: 1px; min-width: 118px; padding: 8px 11px; border: 1.5px solid var(--skin-ink); border-radius: 9px; background: var(--skin-page-2); color: var(--skin-ink); box-shadow: 2px 2px 0 var(--skin-shadow); transform: translateY(50%); }
.missions-panel[data-skin="paper"] .missions-hero-bubble::after { content: ""; position: absolute; right: -7px; bottom: calc(50% - 6.25px); width: 11px; height: 11px; background: var(--skin-page-2); border-right: 1.5px solid var(--skin-ink); border-bottom: 1.5px solid var(--skin-ink); transform: rotate(-45deg); }
.missions-panel[data-skin="paper"] .missions-hero-bubble b { font-size: 11px; line-height: 1.2; }
.missions-panel[data-skin="paper"] .missions-hero-bubble span { font-size: 8.5px; color: var(--skin-ink-3); }
@keyframes missions-hero-drift { from { transform: scale(var(--hero-scale, 1.12)) translateX(calc(-1 * var(--hero-pan, 4%))); } to { transform: scale(var(--hero-scale, 1.12)) translateX(var(--hero-pan, 4%)); } }
@keyframes missions-hero-mist { from { transform: translate3d(0, 0, 0); } to { transform: translate3d(-50%, 0, 0); } }
@keyframes missions-hero-sweep { 0% { transform: translateX(-130%); } 45% { transform: translateX(130%); } 100% { transform: translateX(130%); } }
@keyframes missions-hero-mote { 0% { transform: translate3d(0, 16px, 0) scale(.7); opacity: 0; } 18% { opacity: .5; } 72% { opacity: .32; } 100% { transform: translate3d(6px, -54px, 0) scale(1.05); opacity: 0; } }
@media (prefers-reduced-motion: reduce) {
  .missions-panel[data-skin="paper"] .missions-hero-photo { animation: none; transform: none; }
  .missions-panel[data-skin="paper"] .missions-hero-frame::before,
  .missions-panel[data-skin="paper"] .missions-hero-frame::after,
  .missions-panel[data-skin="paper"] .missions-hero-air i { animation: none; }
}

/* Header over the hero: kicker, title, scope, actions. */
.missions-panel[data-skin="paper"] .missions-head--hero { position: absolute; z-index: 4; inset: 0; height: 172px; display: block; padding: 0 30px; pointer-events: none; }
.missions-panel[data-skin="paper"] .missions-kicker { position: absolute; top: 17px; left: 30px; display: flex; align-items: center; gap: 8px; color: var(--skin-ink-3); font-size: 8.5px; font-weight: 800; letter-spacing: .2em; text-transform: uppercase; }
.missions-panel[data-skin="paper"] .missions-kicker-rule { width: 20px; height: 2px; border-radius: 2px; background: var(--skin-accent-strong); transform: rotate(-2deg); }
.missions-panel[data-skin="paper"] .missions-head--hero .missions-title { position: absolute; left: 30px; bottom: 30px; margin: 0; color: var(--skin-ink); font-family: var(--skin-display); font-size: 38px; font-weight: 800; letter-spacing: -.035em; line-height: 1; pointer-events: auto; }
.missions-panel[data-skin="paper"] .missions-title-mark { display: inline-grid; place-items: center; width: 31px; height: 31px; margin-left: 11px; vertical-align: middle; border: 1.5px solid var(--skin-ink); border-radius: 8px 9px 8px 10px; background: var(--skin-accent); color: var(--skin-ink); font: 800 17px/1 var(--skin-display); box-shadow: 2px 2px 0 var(--skin-shadow); transform: rotate(2deg); }
.missions-panel[data-skin="paper"] .missions-head--hero .missions-scope { position: absolute; left: 31px; bottom: 8px; color: var(--skin-ink-3); font-size: 11px; }
.missions-panel[data-skin="paper"] .missions-head--hero .missions-scope::before { content: ""; display: inline-block; width: 6px; height: 6px; margin-right: 7px; border-radius: 50%; background: var(--skin-good); vertical-align: 1px; }
.missions-panel[data-skin="paper"] .missions-head--hero .missions-actions { position: absolute; top: 18px; right: 19px; margin: 0; pointer-events: auto; }

/* Tabs, toolbar, search and filters. */
.missions-panel[data-skin="paper"] .missions-tabs { height: 44px; margin-top: 0; padding: 0 30px; gap: 26px; border-bottom: 1.5px solid var(--skin-ink); background-color: var(--skin-page); background-image: radial-gradient(var(--skin-grain) .55px, transparent .6px); background-size: 9px 9px; }
.missions-panel[data-skin="paper"] .missions-tab { height: 44px; color: var(--skin-ink-3); font-size: 11.5px; letter-spacing: .02em; }
.missions-panel[data-skin="paper"] .missions-tab[aria-selected="true"] { color: var(--skin-ink); border-bottom: 3px solid var(--skin-accent-strong); font-weight: 700; }
.missions-panel[data-skin="paper"] .missions-tab-count { display: grid; place-items: center; flex: none; width: 24px; height: 24px; min-width: 0; padding: 0; border: 1.5px solid var(--skin-ink); border-radius: 50%; background: var(--skin-accent); color: var(--skin-ink); font: 700 11px/1 var(--skin-mono); }
/* Settings wears the same ink as the bar: the nav is a card of the page, the
   selected section takes the orange of a chosen tab. */
.missions-panel[data-skin="paper"] .missions-settings-nav { border: 1.5px solid var(--skin-ink); border-radius: 9px; background: var(--skin-page-2); box-shadow: 2px 2px 0 var(--skin-shadow); }
.missions-panel[data-skin="paper"] .missions-settings-tab { color: var(--skin-ink-2); font-family: var(--skin-display); font-size: 11px; letter-spacing: .03em; }
.missions-panel[data-skin="paper"] .missions-settings-tab[aria-selected="true"] { background: color-mix(in srgb, var(--skin-accent) 55%, var(--skin-page-2)); color: var(--skin-ink); font-weight: 800; }
.missions-panel[data-skin="paper"] .missions-settings-note { border: 1.5px dashed var(--skin-line-strong); border-radius: 9px; background: var(--skin-page-2); }
.missions-panel[data-skin="paper"] .missions-settings-note-text { color: var(--skin-ink-3); font-family: var(--skin-display); font-size: 11px; }
.missions-panel[data-skin="paper"] .missions-toolbar { padding: 11px 30px 8px; gap: 7px; background-color: var(--skin-page); background-image: radial-gradient(var(--skin-grain) .55px, transparent .6px); background-size: 9px 9px; }
.missions-panel[data-skin="paper"] .missions-search { height: 32px; border: 1.5px solid var(--skin-ink); border-radius: 8px; background: var(--skin-page-2); color: var(--skin-ink-3); box-shadow: 1px 1px 0 var(--skin-shadow); }
.missions-panel[data-skin="paper"] .missions-search input { color: var(--skin-ink); font-size: 12.5px; }
.missions-panel[data-skin="paper"] .missions-search input::placeholder { color: var(--skin-ink-3); }
.missions-panel[data-skin="paper"] .missions-select { border: 1.5px solid var(--skin-ink); border-radius: 8px; background: var(--skin-page-2); box-shadow: 1px 1px 0 var(--skin-shadow); color: var(--skin-ink-2); }
.missions-panel[data-skin="paper"] .missions-status-menu { border: 1.5px solid var(--skin-ink); border-radius: 9px; background: var(--skin-page-2); box-shadow: 2px 2px 0 var(--skin-shadow); }
.missions-panel[data-skin="paper"] .missions-status-option:hover { background: color-mix(in srgb, var(--skin-ink) 8%, transparent); }
.missions-panel[data-skin="paper"] .missions-status-actions { border-color: var(--skin-line); }
.missions-panel[data-skin="paper"] .missions-dash-link { font-family: var(--skin-display); }
.missions-panel[data-skin="paper"] .missions-select-label { color: var(--skin-ink-3); font-size: 9px; }
.missions-panel[data-skin="paper"] .missions-select-value { color: var(--skin-ink); font-weight: 600; }
.missions-panel[data-skin="paper"] .missions-select[data-active="true"] { border-color: var(--skin-accent-strong); background: color-mix(in srgb, var(--skin-warn) 52%, var(--skin-page-2)); }
.missions-panel[data-skin="paper"] .missions-switch { color: var(--skin-ink-2); font-size: 10.5px; }
.missions-panel[data-skin="paper"] .missions-switch-track { border: 1.5px solid var(--skin-ink); background: var(--skin-page-2); box-shadow: 1px 1px 0 var(--skin-shadow); }
.missions-panel[data-skin="paper"] .missions-switch-thumb {
  border-radius: 0;
  box-shadow: none;
  background: var(--skin-ink);
  clip-path: polygon(50% 0%, 72.6% 27.4%, 100% 50%, 72.6% 72.6%, 50% 100%, 27.4% 72.6%, 0% 50%, 27.4% 27.4%);
}
.missions-panel[data-skin="paper"] .missions-switch-thumb::after {
  content: "";
  position: absolute;
  inset: 0;
  width: 4px;
  height: 4px;
  margin: auto;
  border-radius: 50%;
  background: var(--skin-page-2);
}
.missions-panel[data-skin="paper"] .missions-switch[aria-checked="true"] .missions-switch-track { background: var(--skin-accent); border-color: var(--skin-ink); }
.missions-panel[data-skin="paper"] .missions-switch[aria-checked="true"] .missions-switch-thumb { background: var(--skin-accent-ink); }
.missions-panel[data-skin="paper"] .missions-switch[aria-checked="true"] .missions-switch-thumb::after { background: var(--skin-accent); }
.missions-panel[data-skin="paper"] .missions-blocked .missions-switch[aria-checked="true"] .missions-switch-track { background: var(--skin-danger); border-color: var(--skin-danger-strong); }
.missions-panel[data-skin="paper"] .missions-blocked .missions-switch[aria-checked="true"] .missions-switch-thumb::after { background: var(--skin-danger); }
.missions-panel[data-skin="paper"] .missions-clear { height: 29px; padding: 0 9px; border: 1.5px dashed var(--skin-line-strong); border-radius: 7px; color: var(--skin-ink-3); text-decoration: none; font-size: 10px; }
.missions-panel[data-skin="paper"] .missions-clear:hover { border-color: var(--skin-ink); color: var(--skin-ink); }

.missions-panel[data-skin="paper"] .missions-sect { background: color-mix(in srgb, var(--skin-ink) 6%, transparent); }
.missions-panel[data-skin="paper"] .missions-card-sub { color: var(--skin-ink-3); font-family: var(--skin-display); letter-spacing: .01em; }
.missions-panel[data-skin="paper"] .missions-card--widget .missions-card-foot, .missions-panel[data-skin="paper"] .missions-rowitem { border-color: var(--skin-line); }
.missions-panel[data-skin="paper"] .missions-rowage[data-quiet="true"] { color: var(--skin-attention); }
.missions-panel[data-skin="paper"] .missions-row { font-family: var(--skin-display); }
.missions-panel[data-skin="paper"] .missions-rowkey { font-family: var(--skin-mono); }
.missions-panel[data-skin="paper"] .missions-row[data-state="in-review"] .missions-rowdot { background: var(--skin-info-strong); }
.missions-panel[data-skin="paper"] .missions-row[data-state="ready-for-prod"] .missions-rowdot { background: var(--skin-alt-strong); }
.missions-panel[data-skin="paper"] .missions-row[data-state="in-progress"] .missions-rowdot { background: var(--skin-warn-ink); }
.missions-panel[data-skin="paper"] .missions-row[data-state="ready"] .missions-rowdot { background: var(--skin-good-strong); }
.missions-panel[data-skin="paper"] .missions-row[data-state="to-refine"] .missions-rowdot { background: var(--skin-quiet-strong); }
.missions-panel[data-skin="paper"] .missions-rowwhy { font-family: var(--skin-display); border: 1px solid var(--skin-line-strong); background: var(--skin-page); color: var(--skin-ink-2); }
:root[data-ds-dark-theme] .missions-rowage[data-quiet="true"],
body[data-ds-dark-theme] .missions-rowage[data-quiet="true"] { color: var(--skin-attention); }

/* Cards: ink frame and offset print shadow. */
/* The paper skin frames the two remaining variants; the pick keeps its geometry. */
.missions-panel[data-skin="paper"] .missions-card { position: relative; border: 1.5px solid var(--skin-ink); border-radius: 12px 12px 13px 3px; background: var(--skin-page-2); box-shadow: 3px 3px 0 var(--skin-shadow); transition: background-color .12s ease, box-shadow .12s ease; }
.missions-panel[data-skin="paper"] .missions-card[data-interactive="true"]:hover { border-color: var(--skin-ink); background: color-mix(in srgb, var(--skin-accent) 8%, var(--skin-page-2)); box-shadow: 5px 5px 0 var(--skin-shadow); }
.missions-panel[data-skin="paper"] .missions-card[data-interactive="true"]:focus-visible { outline: 2px solid var(--skin-accent-strong); outline-offset: 2px; }
.missions-panel[data-skin="paper"] .missions-card[data-interactive="true"][aria-pressed="true"] { border-color: var(--skin-accent-strong); background: color-mix(in srgb, var(--skin-accent) 22%, var(--skin-page-2)); box-shadow: 3px 3px 0 var(--skin-accent-strong); }
.missions-panel[data-skin="paper"] .missions-card[data-priority="urgent"] { border-left: 4px solid var(--skin-danger-strong); padding-left: 12px; }
.missions-panel[data-skin="paper"] .missions-card-top { gap: 6px; }
.missions-panel[data-skin="paper"] .missions-prio { color: var(--skin-ink-3); }
.missions-panel[data-skin="paper"] .missions-prio[data-priority="normal"] { color: var(--skin-ink-2); }
.missions-panel[data-skin="paper"] .missions-prio[data-priority="high"] { color: var(--skin-accent-strong); }
.missions-panel[data-skin="paper"] .missions-prio[data-priority="urgent"] { color: var(--skin-danger-strong); }
.missions-panel[data-skin="paper"] .missions-prio[data-priority="urgent"] .prio-chip { fill: var(--skin-danger); opacity: 1; }
.missions-panel[data-skin="paper"] .missions-prio[data-priority="urgent"] .prio-mark { fill: var(--skin-ink); }
/* Le bloc sombre manga ne redéfinit pas --skin-accent (palette claire) : c'est
   cet orange clair qui tient le contraste du high sur --skin-page-2. */
body[data-ds-dark-theme] .missions-panel[data-skin="paper"] .missions-prio[data-priority="high"] { color: var(--skin-accent); }
body[data-ds-dark-theme] .missions-panel[data-skin="paper"] .missions-prio[data-priority="urgent"] .prio-chip { fill: var(--skin-danger-strong); }
.missions-panel[data-skin="paper"] .missions-card-title { color: var(--skin-ink); font-size: 14.5px; font-weight: 600; line-height: 1.35; }
.missions-panel[data-skin="paper"] .missions-card-head-title { color: var(--skin-ink); }
.missions-panel[data-skin="paper"] .missions-card-meta { color: var(--skin-ink-3); }
.missions-panel[data-skin="paper"] .missions-card-foot { color: var(--skin-ink-3); font-size: 10.5px; }

/* Drawer: an orange spine, a portrait, inked actions. */
.missions-panel[data-skin="paper"] .missions-drawer { position: relative; width: 404px; max-width: 46%; padding: 16px 22px 24px 40px; border-left: 1.5px solid var(--skin-ink); background: var(--skin-page); color: var(--skin-ink); }
.missions-panel[data-skin="paper"] .missions-drawer::before { content: "WORKSPACE MISSIONS"; position: absolute; left: 0; top: 0; bottom: 0; width: 20px; display: flex; align-items: center; justify-content: center; writing-mode: vertical-rl; transform: rotate(180deg); background: var(--skin-accent); border-right: 1.5px solid var(--skin-ink); color: var(--skin-ink); font-size: 8px; font-weight: 800; letter-spacing: .16em; }
.missions-panel[data-skin="paper"] .missions-drawer-head { gap: 10px; align-items: flex-start; }
.missions-panel[data-skin="paper"] .missions-drawer-portrait { flex: none; width: 56px; height: 56px; border-radius: 50%; overflow: hidden; border: 2px solid var(--skin-ink); background: var(--skin-page-2); box-shadow: 2px 2px 0 var(--skin-shadow); }
.missions-panel[data-skin="paper"] .missions-drawer-portrait img,
.missions-panel[data-skin="paper"] .missions-drawer-portrait svg { width: 100%; height: 100%; object-fit: cover; display: block; }
.missions-panel[data-skin="paper"] .missions-drawer-key { color: var(--skin-ink-3); font-size: 10px; }
.missions-panel[data-skin="paper"] .missions-drawer-title { color: var(--skin-ink); font-family: var(--skin-display); font-size: 19px; line-height: 1.15; }
.missions-panel[data-skin="paper"] .missions-drawer-close { border: 1.5px solid var(--skin-ink); border-radius: 7px; background: var(--skin-page-2); color: var(--skin-ink); }
.missions-panel[data-skin="paper"] .missions-drawer-tabs { gap: 20px; border-bottom: 1.5px solid var(--skin-ink); }
.missions-panel[data-skin="paper"] .missions-drawer-tab { height: 32px; color: var(--skin-ink-3); font-size: 10.5px; font-weight: 800; letter-spacing: .06em; text-transform: uppercase; }
.missions-panel[data-skin="paper"] .missions-drawer-tab:hover { color: var(--skin-ink); }
.missions-panel[data-skin="paper"] .missions-drawer-tab[aria-selected="true"] { color: var(--skin-ink); border-bottom: 3px solid var(--skin-accent-strong); }
.missions-panel[data-skin="paper"] .missions-drawer-panel .missions-props { border-top: 0; }
.missions-panel[data-skin="paper"] .missions-props { grid-template-columns: 92px 1fr; gap: 0 12px; border-top: 1.5px solid var(--skin-ink); }
.missions-panel[data-skin="paper"] .missions-props dt, .missions-panel[data-skin="paper"] .missions-props dd { padding: 6px 0; border-bottom: 1px dashed var(--skin-line); }
.missions-panel[data-skin="paper"] .missions-props dt { color: var(--skin-ink-3); font-size: 10px; letter-spacing: .08em; text-transform: uppercase; }
.missions-panel[data-skin="paper"] .missions-props dd { color: var(--skin-ink); font-size: 11.5px; }
.missions-panel[data-skin="paper"] .missions-action { border: 1.5px solid var(--skin-ink); border-radius: 8px; background: var(--skin-page-2); color: var(--skin-ink); box-shadow: 2px 2px 0 var(--skin-shadow); font-size: 11.5px; }
.missions-panel[data-skin="paper"] .missions-action--primary { background: var(--skin-ink); color: var(--skin-page); }
.missions-panel[data-skin="paper"] .missions-action:focus-visible { outline-color: var(--skin-ink); }
.missions-panel[data-skin="paper"] .missions-action--danger-armed { background: var(--skin-accent-strong); color: var(--skin-page); }
.missions-panel[data-skin="paper"] .missions-action--armed { background: var(--skin-ink); color: var(--skin-page); }
/* Pinned, the frame and its inner filet take the skin's ink on paper: the
   pin is planted, and the state reads before the tooltip. The hover keeps
   the paper and the ink. */
.missions-panel[data-skin="paper"] .missions-action--pinned { border: 1.5px solid var(--skin-ink); background: var(--skin-page-2); color: var(--skin-ink); box-shadow: 2px 2px 0 var(--skin-shadow); }
.missions-panel[data-skin="paper"] .missions-action--pinned:hover { background: var(--skin-page-2); color: var(--skin-ink); }
.missions-panel[data-skin="paper"] .missions-drawer-note { padding: 6px 9px; border-left: 3px solid var(--skin-accent); background: color-mix(in srgb, var(--skin-accent) 12%, var(--skin-page)); color: var(--skin-ink-2); font-size: 10.5px; }
.missions-panel[data-skin="paper"] .missions-declare { gap: 7px; border-top: 1.5px solid var(--skin-ink); }
.missions-panel[data-skin="paper"] .missions-blocked { border: 1.5px solid var(--skin-ink); border-radius: 8px; background: var(--skin-page-2); box-shadow: 2px 2px 0 var(--skin-shadow); }
.missions-panel[data-skin="paper"] .missions-blocked[data-blocked="true"] { border-color: var(--skin-danger-strong); background: color-mix(in srgb, var(--skin-danger) 10%, var(--skin-page-2)); }
.missions-panel[data-skin="paper"] .missions-blocked-title { font-family: var(--skin-display, inherit); letter-spacing: .01em; }
.missions-panel[data-skin="paper"] .missions-blocked-reason-meta, .missions-panel[data-skin="paper"] .missions-blocked-reason-note { color: var(--skin-ink-3); }
.missions-panel[data-skin="paper"] .missions-blocked-reason-text { color: var(--skin-ink); }
.missions-panel[data-skin="paper"] .missions-blocked-reason-link { color: var(--skin-danger-strong); }
.missions-panel[data-skin="paper"] .missions-blocked-input { border: 1.5px solid var(--skin-ink); border-radius: 6px; background: var(--skin-page); color: var(--skin-ink); }
.missions-panel[data-skin="paper"] .missions-priority-select { border: 1.5px solid var(--skin-ink); border-radius: 6px; background: var(--skin-page); color: var(--skin-ink); }
.missions-panel[data-skin="paper"] .missions-priority-note { color: var(--skin-ink-3); }
.missions-panel[data-skin="paper"] .missions-priority-note--error { color: var(--skin-danger-strong); }
.missions-panel[data-skin="paper"] .missions-points-select { border: 1.5px solid var(--skin-ink); border-radius: 6px; background: var(--skin-page); color: var(--skin-ink); }
.missions-panel[data-skin="paper"] .missions-points-note { color: var(--skin-ink-3); }
.missions-panel[data-skin="paper"] .missions-points-note--error { color: var(--skin-danger-strong); }
.missions-panel[data-skin="paper"] .missions-blocked-apply { border: 1.5px solid var(--skin-danger-strong); border-radius: 6px; background: var(--skin-danger); color: var(--skin-page); box-shadow: 2px 2px 0 var(--skin-shadow); }
.missions-panel[data-skin="paper"] .missions-blocked-cancel { border: 1.5px solid var(--skin-ink); border-radius: 6px; color: var(--skin-ink-2); }
.missions-panel[data-skin="paper"] .missions-declare-label { color: var(--skin-ink-3); font-family: var(--skin-mono); font-size: 9.5px; letter-spacing: .08em; }
.missions-panel[data-skin="paper"] .missions-declare-input { height: 30px; border: 1.5px solid var(--skin-ink); border-radius: 7px; background: var(--skin-page-2); color: var(--skin-ink); font-size: 11.5px; box-shadow: 1px 1px 0 var(--skin-shadow); }
.missions-panel[data-skin="paper"] .missions-declare-input:focus { outline: 2px solid var(--skin-accent-strong); outline-offset: 1px; }
.missions-panel[data-skin="paper"] .missions-declare-save { height: 30px; border: 1.5px solid var(--skin-ink); border-radius: 8px; background: var(--skin-page-2); color: var(--skin-ink); box-shadow: 2px 2px 0 var(--skin-shadow); font-size: 11.5px; font-weight: 600; }
.missions-panel[data-skin="paper"] .missions-declare-save:hover:not(:disabled) { background: var(--skin-page-3); }
.missions-panel[data-skin="paper"] .missions-declare-note { color: var(--skin-ink-3); font-size: 10.5px; }
.missions-panel[data-skin="paper"] .missions-declare-note--error { color: var(--skin-danger-strong); }
.missions-panel[data-skin="paper"] .missions-pairs-item { color: var(--skin-ink); font-size: 11.5px; }
.missions-panel[data-skin="paper"] .missions-pairs-branch { font-family: var(--skin-mono); }
.missions-panel[data-skin="paper"] .missions-pairs-base { color: var(--skin-ink-3); }
.missions-panel[data-skin="paper"] .missions-pairs-first { color: var(--skin-ink-3); }
.missions-panel[data-skin="paper"] .missions-tolgee-note { color: var(--skin-ink-3); font-size: 10.5px; }
.missions-panel[data-skin="paper"] .missions-tolgee-note--error { color: var(--skin-danger-strong); }
.missions-panel[data-skin="paper"] .missions-journal-meta { color: var(--skin-ink-3); }
.missions-panel[data-skin="paper"] .missions-journal-text { border: 1.5px solid var(--skin-line); border-radius: 8px; background: var(--skin-page-2); color: var(--skin-ink-2); }
.missions-panel[data-skin="paper"] .missions-journal-hint { color: var(--skin-ink-3); }
.missions-panel[data-skin="paper"] .missions-checklist-meta { color: var(--skin-ink-3); }
.missions-panel[data-skin="paper"] .missions-checklist-body { border: 1.5px solid var(--skin-line); border-radius: 8px; background: var(--skin-page-2); }
.missions-panel[data-skin="paper"] .missions-checklist-title { color: var(--skin-ink); }
.missions-panel[data-skin="paper"] .missions-checklist-item, .missions-panel[data-skin="paper"] .missions-checklist-bullet { color: var(--skin-ink-2); }
.missions-panel[data-skin="paper"] .missions-checklist-text, .missions-panel[data-skin="paper"] .missions-checklist-note, .missions-panel[data-skin="paper"] .missions-checklist-hint { color: var(--skin-ink-3); }
.missions-panel[data-skin="paper"] .missions-checklist-box { border: 1.5px solid var(--skin-line-strong); border-radius: 3px; }
.missions-panel[data-skin="paper"] .missions-checklist-box[aria-checked="true"] { border-color: var(--skin-ink); background: var(--skin-ink); }
.missions-panel[data-skin="paper"] .missions-checklist-box[aria-checked="true"]::after { color: var(--skin-page); }
.missions-panel[data-skin="paper"] .missions-drawer--empty { border-left: 1.5px dashed var(--skin-line-strong); }
.missions-panel[data-skin="paper"] .missions-drawer-hint { color: var(--skin-ink-3); }

/* Repositories: the workspace root as a paper ledger, ink names, a stamped row. */
.missions-panel[data-skin="paper"] .missions-repos { padding-top: 12px; }
.missions-panel[data-skin="paper"] .missions-repo-head { border-bottom: 1.5px solid var(--skin-line-strong); color: var(--skin-ink-3); font-size: 9px; }
.missions-panel[data-skin="paper"] .missions-repo-rowitem { border-bottom: 1px solid var(--skin-line); }
.missions-panel[data-skin="paper"] .missions-repo { border-radius: 6px; color: var(--skin-ink); }
.missions-panel[data-skin="paper"] .missions-repo:hover { background: color-mix(in srgb, var(--skin-accent) 22%, transparent); }
.missions-panel[data-skin="paper"] .missions-repo-main, .missions-panel[data-skin="paper"] .missions-repo-push, .missions-panel[data-skin="paper"] .missions-repo-remove { color: var(--skin-ink-3); border-radius: 6px; }
.missions-panel[data-skin="paper"] .missions-repo-main:hover:not(:disabled), .missions-panel[data-skin="paper"] .missions-repo-push:hover:not(:disabled) { background: color-mix(in srgb, var(--skin-accent) 22%, transparent); color: var(--skin-ink); }
.missions-panel[data-skin="paper"] .missions-repo-remove:hover:not(:disabled) { background: color-mix(in srgb, var(--skin-danger) 18%, transparent); color: var(--skin-danger-strong); }
.missions-panel[data-skin="paper"] .missions-repo-main:focus-visible, .missions-panel[data-skin="paper"] .missions-repo-push:focus-visible, .missions-panel[data-skin="paper"] .missions-repo-remove:focus-visible { outline-color: var(--skin-ink); }
.missions-panel[data-skin="paper"] .missions-repo-name { font-family: var(--skin-mono); color: var(--skin-ink); }
.missions-panel[data-skin="paper"] .missions-repo-kind { border-color: var(--skin-line-strong); color: var(--skin-ink-3); }
.missions-panel[data-skin="paper"] .missions-repo-branch { color: var(--skin-ink-2); font-family: var(--skin-mono); }
.missions-panel[data-skin="paper"] .missions-repo-state { border: 1px solid var(--skin-line-strong); background: var(--skin-page-2); color: var(--skin-ink-2); }
.missions-panel[data-skin="paper"] .missions-repo-state[data-dirty="true"] { border-color: var(--skin-accent-strong); color: var(--skin-accent-strong); }
.missions-panel[data-skin="paper"] .missions-repo-state[data-error="true"] { border-color: var(--skin-danger-strong); color: var(--skin-danger-strong); }
.missions-panel[data-skin="paper"] .missions-repo-age { color: var(--skin-ink-3); }
.missions-panel[data-skin="paper"] .missions-repos-gesture { border: 1.5px solid var(--skin-ink); border-radius: 8px; background: var(--skin-page-2); color: var(--skin-ink); }
.missions-panel[data-skin="paper"] .missions-repos-gesture.is-done { border-color: var(--skin-good-strong); background: color-mix(in srgb, var(--skin-good) 28%, var(--skin-page-2)); }
.missions-panel[data-skin="paper"] .missions-repos-gesture.is-partial { border-color: var(--skin-accent); background: color-mix(in srgb, var(--skin-warn) 30%, var(--skin-page-2)); }
.missions-panel[data-skin="paper"] .missions-repos-gesture.is-error { border-color: var(--skin-danger-strong); background: color-mix(in srgb, var(--skin-danger) 22%, var(--skin-page-2)); }
.missions-panel[data-skin="paper"] .missions-repos-note { color: var(--skin-ink-3); }
.missions-panel[data-skin="paper"] .missions-repos-error { border: 1.5px solid var(--skin-danger-strong); background: color-mix(in srgb, var(--skin-danger) 22%, var(--skin-page-2)); color: var(--skin-ink); }
.missions-panel[data-skin="paper"] .missions-usage-title { color: var(--skin-ink-3); font-family: var(--skin-display); letter-spacing: .12em; }
.missions-panel[data-skin="paper"] .missions-usage-row, .missions-panel[data-skin="paper"] .missions-usage-top-item { border-bottom-color: var(--skin-line); }
.missions-panel[data-skin="paper"] .missions-usage-label, .missions-panel[data-skin="paper"] .missions-usage-count { color: var(--skin-ink); }
.missions-panel[data-skin="paper"] .missions-usage-verdict { border: 1px solid var(--skin-line-strong); }
.missions-panel[data-skin="paper"] .missions-usage-verdict--grow { background: var(--skin-good); border-color: var(--skin-good-strong); color: var(--skin-good-strong); }
.missions-panel[data-skin="paper"] .missions-usage-verdict--keep { background: var(--skin-info); border-color: var(--skin-info-strong); color: var(--skin-info-strong); }
.missions-panel[data-skin="paper"] .missions-usage-verdict--improve { background: var(--skin-warn); border-color: var(--skin-warn-ink); color: var(--skin-warn-ink); }
.missions-panel[data-skin="paper"] .missions-usage-verdict--remove { background: var(--skin-danger); border-color: var(--skin-danger-strong); color: var(--skin-danger-strong); }
.missions-panel[data-skin="paper"] .missions-usage-verdict--none { background: var(--skin-page-3); border-color: var(--skin-line); color: var(--skin-ink-3); }
.missions-panel[data-skin="paper"] .missions-usage-value { background: var(--skin-page-3); color: var(--skin-ink-2); font-family: var(--skin-mono); }
.missions-panel[data-skin="paper"] .missions-usage-note { color: var(--skin-ink-3); }
.missions-panel[data-skin="paper"] .missions-drawer-section-title { color: var(--skin-ink-3); font-family: var(--skin-display); font-size: 9px; letter-spacing: .08em; }
.missions-panel[data-skin="paper"] .missions-repo-tabs { gap: 20px; border-bottom: 1.5px solid var(--skin-ink); }
.missions-panel[data-skin="paper"] .missions-repo-tab { height: 32px; color: var(--skin-ink-3); font-family: var(--skin-display); font-size: 10.5px; font-weight: 800; letter-spacing: .06em; text-transform: uppercase; }
.missions-panel[data-skin="paper"] .missions-repo-tab[aria-selected="true"] { border-bottom: 3px solid var(--skin-accent-strong); color: var(--skin-ink); }
.missions-panel[data-skin="paper"] .missions-history-branch { border: 1.5px solid var(--skin-ink); border-radius: 6px; background-color: var(--skin-page-2); background-image: var(--skin-select-arrow); color: var(--skin-ink); font-family: var(--skin-mono); }
.missions-panel[data-skin="paper"] .missions-history-total { color: var(--skin-ink-3); }
.missions-panel[data-skin="paper"] .missions-history-hash { color: var(--skin-accent-strong); font-family: var(--skin-mono); }
.missions-panel[data-skin="paper"] .missions-history-age { color: var(--skin-ink-3); }
.missions-panel[data-skin="paper"] .missions-history-subject { color: var(--skin-ink); }
.missions-panel[data-skin="paper"] .missions-history-more { padding: 4px 10px; border: 1.5px solid var(--skin-ink); border-radius: 6px; background: var(--skin-page-2); color: var(--skin-ink); }

/* The tooltip under the illustrated skin: a slip cut from the page's paper,
   ink border and offset print shadow, like the drawer's own cards. */
.missions-panel[data-skin="paper"] .missions-tip { border: 1.5px solid var(--skin-ink); border-radius: 7px; background: var(--skin-page-2); color: var(--skin-ink); box-shadow: 2px 2px 0 var(--skin-shadow); font-family: var(--skin-display); }
/* Dark keeps the same tokens: the skin's own dark values carry it, and only
   the shadow deepens so the bubble still lifts off the page. */
:root[data-ds-dark-theme] .missions-tip,
body[data-ds-dark-theme] .missions-tip { box-shadow: 0 8px 20px color-mix(in srgb, var(--dsw-alias-label-primary, CanvasText) 26%, transparent); }

.missions-panel[data-skin="paper"] .missions-loader { color: var(--skin-ink-3); min-height: 340px; }
.missions-panel[data-skin="paper"] .missions-loader-label { font-family: var(--skin-display); font-size: 13px; letter-spacing: .04em; text-transform: uppercase; }
.missions-panel[data-skin="paper"] .missions-sharingan { width: 86px; height: 86px; filter: drop-shadow(0 0 16px color-mix(in srgb, var(--skin-danger) 50%, transparent)); animation: missions-sharingan-pulse 1.6s ease-in-out infinite alternate; }
.missions-panel[data-skin="paper"] .missions-sharingan svg { width: 100%; height: 100%; overflow: visible; }
.missions-panel[data-skin="paper"] .missions-sharingan-tomoe { transform-box: view-box; transform-origin: 60px 60px; animation: missions-sharingan-spin 1.6s linear infinite; }
@keyframes missions-sharingan-spin { to { transform: rotate(360deg); } }
@keyframes missions-sharingan-pulse { from { opacity: .8; } to { opacity: 1; } }

/* Narrow panel: keep the header, lose the bubble and shrink the portrait. */
@media (prefers-reduced-motion: reduce) {
  .missions-panel[data-skin="paper"] .missions-card { transition: none; }
  .missions-panel[data-skin="paper"] .missions-card[data-interactive="true"]:hover { transform: none; }
}

@container (max-width: 760px) {
  .missions-panel[data-skin="paper"] .missions-hero { height: 150px; }
  .missions-panel[data-skin="paper"] .missions-head--hero { height: 150px; }
  .missions-panel[data-skin="paper"] .missions-head--hero .missions-title { font-size: 30px; bottom: 24px; }
  .missions-panel[data-skin="paper"] .missions-head--hero .missions-scope { bottom: 8px; font-size: 10px; }
  .missions-panel[data-skin="paper"] .missions-hero-avatar { width: 84px; height: 84px; }
  .missions-panel[data-skin="paper"] .missions-hero-bubble { display: none; }
  .missions-panel[data-skin="paper"] .missions-hero-photo { --hero-scale: 1.28; --hero-pan: max(6%, 28px); }
  .missions-panel[data-skin="paper"] .missions-tabs, .missions-panel[data-skin="paper"] .missions-toolbar { padding-left: 22px; padding-right: 22px; }
  .missions-panel[data-skin="paper"] .missions-body { padding-left: 22px; padding-right: 22px; }
  .missions-panel[data-skin="paper"] .missions-head--hero { padding: 0 22px; }
  .missions-panel[data-skin="paper"] .missions-kicker, .missions-panel[data-skin="paper"] .missions-head--hero .missions-title { left: 22px; }
  .missions-panel[data-skin="paper"] .missions-head--hero .missions-scope { left: 23px; }
}

@container (max-width: 300px) {
  .missions-panel[data-skin="paper"] .missions-hero-photo { --hero-scale: 1.36; --hero-pan: max(6%, 28px); }
}


`

    /** Tab icon: a list of tickets. */
    function MissionsGlyph() {
      return h('svg', {
        viewBox: '0 0 16 16',
        width: 15,
        height: 15,
        fill: 'none',
        stroke: 'currentColor',
        'stroke-width': 1.4,
        'stroke-linecap': 'round',
        'aria-hidden': 'true',
      },
        h('rect', { x: 2.2, y: 2.8, width: 11.6, height: 10.4, rx: 1.8 }),
        h('path', { d: 'M5.2 6.6h5.6M5.2 9.2h3.8' }),
      )
    }

    /**
     * The one card of the plugin: an ink frame, then the slots each list fills.
     * The frame (border, radius, background) is shared; the geometry, the paper
     * skin and the interior belong to the variant.
     *
     * `interactive` is what makes a card a control: it takes the click and
     * says so with `data-interactive`, so the stylesheet never draws an
     * affordance a static card would lie about. The pick is a native `button`:
     * it brings the focus ring, the keys and the pressed state by itself.
     */
    function Card({
      as = 'article',
      variant,
      className = '',
      interactive = false,
      pressed,
      onActivate,
      head,
      top,
      title,
      sub,
      body,
      foot,
      children,
      ...rest
    }) {
      const props = { ...rest, className: ['missions-card', `missions-card--${variant}`, className].filter(Boolean).join(' ') }
      if (interactive) {
        props['data-interactive'] = 'true'
        props.onClick = onActivate
      }
      if (pressed !== undefined) props['aria-pressed'] = pressed
      const slot = (value) => (Array.isArray(value) ? value : [value])
      return h(as, props,
        head != null ? h('header', { className: 'missions-card-head' }, ...slot(head)) : null,
        top != null ? h('div', { className: 'missions-card-top' }, ...slot(top)) : null,
        title != null ? h('div', { className: 'missions-card-title' }, title) : null,
        sub != null ? h('p', { className: 'missions-card-sub' }, sub) : null,
        body != null ? h('div', { className: 'missions-card-body' }, ...slot(body)) : null,
        ...slot(children ?? null),
        foot != null ? h('div', { className: 'missions-card-foot' }, ...slot(foot)) : null,
      )
    }

    /**
     * One card of a dashboard section: a title, an optional line saying what
     * the card is for, a count, a body, and an optional footer that keeps the
     * total when the card is taller than its rows.
     */
    function DashboardCard({ title, sub, meta, className, footer, children }) {
      return h(Card, {
        variant: 'widget',
        className,
        head: [
          h('h3', { className: 'missions-card-head-title' }, title),
          h('span', { className: 'missions-card-meta' }, meta),
        ],
        // What the card is for, under its title: the title alone assumes the
        // rule is known, and the rule is exactly what a first read misses.
        sub,
        body: children,
        foot: footer,
      })
    }

    /**
     * One row of the work queue: state dot, key, title, epic, priority and age,
     * then — outside the row's own button — the two gestures the study measured
     * the most: the session and the pin. The row opens the mission in the
     * dashboard's drawer; it never changes tab.
     */
    function DashboardRow({ mission, now, onOpen, onSession, onPin, pinBusy = false }) {
      const age = missionAge(mission.updatedAt, now)
      const step = missionStep(mission)
      const sessionName = step ? `Start a session — ${step}` : 'Start a session'
      const blocked = executionBlocker(mission)
      return h('li', {
        className: 'missions-queue-item',
        'data-state': mission.state,
        'data-pinned': mission.pinned ? 'true' : 'false',
      },
        h('button', {
          type: 'button',
          className: 'missions-queue-open',
          onClick: () => onOpen(mission),
          title: `Open ${mission.key}`,
          'aria-label': `Open ${mission.key} ${mission.title}${age.label ? `, ${age.label}` : ''}${
            age.quiet ? ', not updated for a week' : ''
          }`,
        },
          h('span', { className: 'missions-rowdot', 'aria-hidden': 'true' }),
          h('span', { className: 'missions-rowkey' }, mission.key),
          h('span', { className: 'missions-rowtitle' }, mission.title),
          mission.epic ? h('span', { className: 'missions-rowepic' }, mission.epic) : null,
          h(PriorityMark, { priority: mission.priority }),
          h('span', { className: 'missions-rowage', 'data-quiet': age.quiet ? 'true' : 'false' }, age.label),
        ),
        h('div', { className: 'missions-queue-actions' },
          h('button', {
            type: 'button',
            className: 'missions-action missions-action--compact',
            onClick: () => onSession(mission),
            disabled: blocked !== null,
            title: blocked ?? sessionName,
            'aria-label': sessionName,
          }, 'Start session'),
          h('button', {
            type: 'button',
            className: mission.pinned
              ? 'missions-action missions-action--compact missions-action--pinned'
              : 'missions-action missions-action--compact',
            onClick: () => onPin(mission),
            disabled: pinBusy === mission.key,
            title: mission.pinned ? 'Unpin' : 'Pin',
            'aria-pressed': mission.pinned ? 'true' : 'false',
            'aria-label': mission.pinned ? 'Unpin' : 'Pin',
          }, mission.pinned ? 'Unpin' : 'Pin'),
        ),
      )
    }

    /**
     * The five segments of the queue, each with its count. A `button` with
     * `aria-pressed` is the mode's native form: the keyboard, the focus ring and
     * the pressed state come with it.
     */
    function DashboardSegments({ segments, active, onSegment }) {
      return h('div', { className: 'missions-segments', role: 'group', 'aria-label': 'Work queue segments' },
        segments.map((entry) => h('button', {
          key: entry.id,
          type: 'button',
          className: 'missions-segment',
          'data-segment': entry.id,
          'aria-pressed': active === entry.id ? 'true' : 'false',
          onClick: () => onSegment(entry.id),
        },
          h('span', { className: 'missions-segment-label' }, entry.label),
          h('span', { className: 'missions-segment-count' }, String(entry.missions.length)),
        )),
      )
    }

    /** What a segment says instead of a row when its lens is empty. */
    const EMPTY_SEGMENT = {
      needs: 'Nothing is waiting on you.',
      flight: 'Nothing is in progress.',
      bugs: 'No unblocked bug before its release.',
      priority: 'No unblocked high-priority story before its release.',
      open: 'No open mission is assigned to you.',
    }

    /**
     * The header of a dashboard section: its title, what it counts, and the tab
     * it opens. The link is the digest's way out, and it is the only way the
     * section acts on the panel.
     */
    function SectionHead({ id, title, scope, label, tab, onOpen }) {
      return h('header', { className: 'missions-sect-head' },
        h('h2', { className: 'missions-sect-title', id }, title),
        h('span', { className: 'missions-sect-scope' }, scope),
        h('button', { type: 'button', className: 'missions-sect-link', onClick: () => onOpen(tab) },
          label,
          h('span', { className: 'missions-sect-arrow', 'aria-hidden': 'true' }, '→'),
        ),
      )
    }

    /**
     * One row of a repository card: what the row is about — a repository, or a
     * mission whose branch lingers — the branch, the reason it is there, and
     * the age of the checkout's last commit. The row opens the repository
     * drawer, where the gesture lives.
     */
    function DigestRow({ row, now, onOpen }) {
      const age = missionAge(row.repository?.lastCommit?.date, now)
      const name = row.repository?.name ?? ''
      const key = row.mission?.key ?? name
      const title = row.branch ?? row.repository?.branch ?? ''
      const reason = row.reason ?? 'other'
      return h('li', { className: 'missions-rowitem' },
        h('button', {
          type: 'button',
          className: 'missions-row missions-row--repo',
          'data-reason': reason,
          onClick: () => onOpen(row.repository),
          title: `Open ${name}`,
          'aria-label': `${key} ${title}, ${row.label}${age.label ? `, last commit ${age.label} ago` : ''}`,
        },
          h('span', { className: 'missions-rowkey' }, key),
          h('span', { className: 'missions-rowtitle' }, title || row.label),
          h('span', { className: 'missions-rowwhy', 'data-reason': reason }, row.label),
          h('span', { className: 'missions-rowage', 'data-quiet': age.quiet ? 'true' : 'false' }, age.label),
        ),
      )
    }

    /**
     * The dashboard: one work queue — five segments, the pinned rows first —
     * then the repository digest. The queue is not a digest any more: it shows
     * every row of its segment, and its rows act without leaving the tab. A
     * section whose read failed keeps what it already showed and names the
     * failure: the digest never turns a broken read into a zero.
     */
    function DashboardView({
      missions = [],
      loading,
      theme,
      failed,
      now = Date.now(),
      segment = 'needs',
      onSegment = () => {},
      epic = null,
      onEpic = () => {},
      onOpen,
      onOpenAll,
      onRefresh = () => {},
      onSession = () => {},
      onPin = () => {},
      pinBusy = null,
      note = null,
      summary = null,
      summaryError = null,
      onOpenSection,
      onOpenRepository,
      onRetrySummary,
    }) {
      const scoped = epic ? missions.filter((mission) => mission.epic === epic) : missions
      const segments = dashboardSegments(scoped)
      const active = segments.find((entry) => entry.id === segment) ?? segments[0]
      const epics = dashboardEpics(missions)
      const scope = dashboardScope(scoped)

      // Pinned rows sit above every segment: a pin is a reading order, and the
      // study measured it as one of the two gestures the queue carries. A
      // pinned row leaves its segment below so it is never listed twice.
      const openMissions = scoped.filter((mission) => mission.state !== 'done')
      const pinned = pinnedFirst(openMissions).filter((mission) => mission.pinned === true)
      const rows = active.missions.filter((mission) => mission.pinned !== true)

      const scopeLabel = [
        `${scope.needYou} ${scope.needYou === 1 ? 'needs' : 'need'} you`,
        `${scope.open} open`,
        `${scope.projects} ${scope.projects === 1 ? 'project' : 'projects'}`,
      ].join(' · ')

      // A failed read is not an empty queue: the panel's banner says what broke,
      // so the queue stays quiet instead of claiming there is no work. A warm
      // refresh keeps what it already shows; only a cold mount has nothing.
      const queueBody = missions.length === 0
        ? failed
          ? null
          : loading
            ? h(PanelLoader, { theme })
            : h('div', { className: 'missions-dash-empty' },
                h('p', null, 'No mission is assigned to you yet.'),
                h('p', { className: 'missions-dash-empty-hint' }, 'This is where your queue will appear as soon as the tracker returns one.'),
              )
        : h(React.Fragment, null,
            pinned.length > 0
              ? h('div', { className: 'missions-queue-group', 'data-group': 'pinned' },
                  h('h3', { className: 'missions-queue-grouptitle' }, 'Pinned',
                    h('span', { className: 'missions-queue-groupcount' }, String(pinned.length)),
                  ),
                  h('ul', { className: 'missions-rows' },
                    pinned.map((mission) => h(DashboardRow, {
                      key: mission.key,
                      mission,
                      now,
                      onOpen,
                      onSession,
                      onPin,
                      pinBusy,
                    })),
                  ),
                )
              : null,
            rows.length === 0
              ? h('p', { className: 'missions-card-empty' }, active.missions.length > 0 && pinned.length > 0
                  ? 'Every row of this segment is pinned above.'
                  : EMPTY_SEGMENT[active.id] ?? 'No mission in this segment.')
              : h('ul', { className: 'missions-rows' },
                  rows.map((mission) => h(DashboardRow, {
                    key: mission.key,
                    mission,
                    now,
                    onOpen,
                    onSession,
                    onPin,
                    pinBusy,
                  })),
                ),
          )

      const missionSection = h('section', { className: 'missions-sect missions-queue', 'aria-labelledby': 'missions-sect-missions' },
        h('header', { className: 'missions-sect-head' },
          h('h2', { className: 'missions-sect-title', id: 'missions-sect-missions' }, 'Missions'),
          h('span', { className: 'missions-sect-scope' }, scopeLabel),
          h('div', { className: 'missions-queue-headtools' },
            epics.length > 0
              ? h('select', {
                  className: 'missions-queue-epic',
                  'aria-label': 'Filter by epic',
                  value: epic ?? '',
                  onChange: (event) => onEpic(event.target.value === '' ? null : event.target.value),
                },
                  h('option', { value: '' }, 'All epics'),
                  epics.map((name) => h('option', { key: name, value: name, selected: name === epic }, name)),
                )
              : null,
            h('button', { type: 'button', className: 'missions-btn', onClick: () => onRefresh() }, 'Refresh'),
            h('button', { type: 'button', className: 'missions-btn', onClick: onOpenAll }, 'Open Missions'),
          ),
        ),
        note
          ? h('p', {
              className: note.error ? 'missions-queue-note missions-queue-note--error' : 'missions-queue-note',
              role: note.error ? 'alert' : 'status',
            }, note.text)
          : null,
        h(DashboardSegments, { segments, active: active.id, onSegment }),
        queueBody,
      )

      // The repository digest. A cold failure has no rows to keep, so its cards
      // stay empty and the section's line names the root's failure; a warm one
      // keeps the rows it had. `summary` is null exactly when no read has ever
      // come back, and that is the only case where a card says "—" rather than
      // a number: the panel never invents a zero.
      const repositories = Array.isArray(summary?.repositories) ? summary.repositories : []
      const branches = branchesToPush(missions, repositories)
      const checkouts = checkoutsToFix(repositories)
      const neverPushed = branches.filter((row) => row.neverPushed).length
      const commitsAhead = branches.reduce((total, row) => total + row.ahead, 0)
      const cold = repositories.filter((repository) => {
        const days = ageDays(repository?.lastCommit?.date, now)
        return days !== null && days > COLD_CHECKOUT_DAYS
      }).length
      const scanAge = summary?.scannedAt ? missionAge(summary.scannedAt, now).label : ''
      const scanNote = scanAge ? `scanned ${scanAge} ago` : ''
      const branchFoot = [branches.length > 0
        ? `${neverPushed} never pushed · ${commitsAhead} commit${commitsAhead === 1 ? '' : 's'} ahead`
        : null, scanNote].filter(Boolean).join(' · ')

      const repositoriesSection = summary || summaryError
        ? h('section', { className: 'missions-sect', 'aria-labelledby': 'missions-sect-repositories' },
            h(SectionHead, {
              id: 'missions-sect-repositories',
              title: 'Repositories',
              scope: summary ? repositoryScope(summary).label : 'scan failed',
              label: 'Open Repositories',
              tab: 'repositories',
              onOpen: onOpenSection,
            }),
            // The failure keeps its own line: the section still shows what it
            // has, and the Retry is one gesture that pays a new scan.
            summaryError
              ? h('div', { className: 'missions-sect-error', role: 'alert' },
                  h('span', { className: 'missions-sect-error-text' }, `The repository scan failed: ${summaryError}`),
                  h('button', { type: 'button', className: 'missions-retry', onClick: onRetrySummary }, 'Retry'),
                )
              : null,
            h('div', { className: 'missions-sectgrid' },
              h(DashboardCard, {
                title: 'Branches to push',
                sub: 'Open missions whose branch is not on the remote yet.',
                meta: summary ? branches.length : '—',
                className: 'missions-dash-card--branches',
                footer: summary ? branchFoot : null,
              },
                !summary
                  ? null
                  : branches.length === 0
                    ? h('p', { className: 'missions-card-empty' }, 'Every open mission branch is pushed.')
                    : h('ul', { className: 'missions-rows' },
                        branches.map((row) => h(DigestRow, {
                          key: `${row.repository.name} ${row.branch}`,
                          row,
                          now,
                          onOpen: onOpenRepository,
                        })),
                      ),
              ),
              h(DashboardCard, {
                title: 'Checkouts to fix',
                sub: 'Unreadable, behind, or dirty: the gravest reason wins.',
                meta: summary ? checkouts.length : '—',
                className: 'missions-dash-card--checkouts',
                footer: summary
                  ? [`${cold} cold ${cold === 1 ? 'clone' : 'clones'}`, scanNote].filter(Boolean).join(' · ')
                  : null,
              },
                !summary
                  ? null
                  : checkouts.length === 0
                    ? h('p', { className: 'missions-card-empty' }, 'No checkout needs a gesture.')
                    : h('ul', { className: 'missions-rows' },
                        checkouts.map((row) => h(DigestRow, {
                          key: row.repository.name,
                          row,
                          now,
                          onOpen: onOpenRepository,
                        })),
                      ),
              ),
            ),
          )
        : null

      return h('div', { className: 'missions-dashboard' },
        missionSection,
        repositoriesSection,
      )
    }

    /**
     * Le repère de priorité d'une carte : trois barres dont le nombre allumé
     * porte le niveau, un carré « ! » pour urgent, un carré pointillé quand la
     * priorité manque. La forme se lit sans la couleur ; l'infobulle et le
     * libellé lecteur d'écran donnent le mot.
     */
    function PriorityMark({ priority }) {
      const level = PRIORITY_LEVELS[priority] ?? 0
      const label = priority ? `Priority: ${PRIORITY_LABELS[priority]}` : 'No priority'
      const mark = {
        className: 'missions-prio',
        'data-priority': priority ?? 'none',
        role: 'img',
        'aria-label': label,
        title: label,
      }
      if (!priority) {
        return h('span', mark,
          h('svg', { viewBox: '0 0 12 12', 'aria-hidden': 'true' },
            h('rect', { className: 'prio-none', x: 1.6, y: 1.6, width: 8.8, height: 8.8, rx: 2.6 }),
          ),
        )
      }
      if (priority === 'urgent') {
        return h('span', mark,
          h('svg', { viewBox: '0 0 14 14', 'aria-hidden': 'true' },
            h('rect', { className: 'prio-chip', x: 0, y: 0, width: 14, height: 14, rx: 3.5 }),
            h('rect', { className: 'prio-mark', x: 6.25, y: 3.1, width: 1.5, height: 5.2, rx: 0.75 }),
            h('rect', { className: 'prio-mark', x: 6.25, y: 9.5, width: 1.5, height: 1.5, rx: 0.75 }),
          ),
        )
      }
      return h('span', mark,
        h('svg', { viewBox: '0 0 12 12', 'aria-hidden': 'true' },
          PRIORITY_BARS.map((bar, index) => h('rect', {
            key: index,
            className: index < level ? 'prio-bar' : 'prio-bar prio-bar--off',
            x: bar.x, y: bar.y, width: 3, height: bar.height, rx: 1,
          })),
        ),
      )
    }

    /**
     * A filter with several values, as a list of check boxes.
     *
     * A native select carries one value, and a filter may combine several —
     * so these dimensions get a menu of their own.
     * The chip keeps the bar tight ("Ready", "4 selected"), the menu carries a
     * count per value and a shortcut to clear, and every choice is a real
     * checkbox: the keyboard reaches it without a custom key handler.
     */
    function ChecklistFilter({ label, value, options, labels = {}, counts = {}, allLabel, onChange }) {
      const [open, setOpen] = React.useState(false)
      const box = React.useRef(null)
      const selected = Array.isArray(value) ? value : value === null || value === undefined ? [] : [value]
      const entries = [...options, ...selected.filter((option) => !options.includes(option))]

      // A click outside closes the menu. The listener only lives while the menu
      // is open, and unmounting the panel takes it with the wrapper.
      React.useEffect(() => {
        if (!open) return undefined
        const close = (event) => {
          if (box.current && !box.current.contains(event.target)) setOpen(false)
        }
        document.addEventListener('pointerdown', close)
        return () => document.removeEventListener('pointerdown', close)
      }, [open])

      // The chip stands alone, unlike a sentence, so its label starts with a
      // capital: "In progress" reads as a value, "in progress" as a fragment.
      const labelOf = (option) => {
        const text = labels[option] ?? option
        return text.charAt(0).toUpperCase() + text.slice(1)
      }
      const display = selected.length === 0
        ? 'All'
        : selected.length === 1
          ? labelOf(selected[0])
          : `${selected.length} selected`

      // The list arrives in the panel's order, never in click order: the chip,
      // the session and the list then agree on what "these values" means.
      const choose = (next) => {
        const ordered = entries.filter((entry) => next.includes(entry))
        onChange(ordered.length > 0 ? ordered : null)
      }
      const toggle = (option) => {
        choose(selected.includes(option) ? selected.filter((chosen) => chosen !== option) : [...selected, option])
      }

      const chevron = h('svg', { width: 9, height: 9, viewBox: '0 0 10 10', fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, 'aria-hidden': 'true' },
        h('path', { d: 'M2.5 4 5 6.5 7.5 4' }),
      )

      return h('div', {
        className: 'missions-multi',
        ref: box,
        onKeyDown: (event) => {
          if (event.key === 'Escape' && open) setOpen(false)
        },
      },
        h('button', {
          type: 'button',
          className: 'missions-select',
          'data-active': selected.length > 0 ? 'true' : 'false',
          'data-open': open ? 'true' : 'false',
          'aria-haspopup': 'true',
          'aria-expanded': open ? 'true' : 'false',
          'aria-label': `Filter by ${label.toLowerCase()} (${display})`,
          onClick: () => setOpen((was) => !was),
        },
          h('span', { className: 'missions-select-label' }, label),
          h('span', { className: 'missions-select-value', title: display }, display),
          chevron,
        ),
        open
          ? h('div', { className: 'missions-status-menu' },
              h('ul', { className: 'missions-status-list', role: 'group', 'aria-label': label },
                entries.map((option) => h('li', { key: option, className: 'missions-status-item' },
                  h('label', { className: 'missions-status-option', 'data-state': option },
                    h('input', {
                      type: 'checkbox',
                      checked: selected.includes(option),
                      onChange: () => toggle(option),
                    }),
                    h('span', { className: 'missions-status-name', title: labelOf(option) }, labelOf(option)),
                    h('span', { className: 'missions-status-count', 'aria-hidden': 'true' }, String(counts[option] ?? 0)),
                  ),
                )),
              ),
              // « All » is the absence of a filter, not the list of the values
              // known today: a value that appears tomorrow must not be filtered
              // out by a bar saved yesterday.
              allLabel
                ? h('div', { className: 'missions-status-actions' },
                    h('button', { type: 'button', onClick: () => onChange(null) }, allLabel),
                  )
                : null,
            )
          : null,
      )
    }

    function PriorityFilter({ missions, value, onChange }) {
      const counts = {}
      for (const mission of missions) {
        if (mission.priority) counts[mission.priority] = (counts[mission.priority] ?? 0) + 1
      }
      return h(ChecklistFilter, {
        label: 'Priority',
        value,
        options: priorityOptions(missions),
        labels: PRIORITY_LABELS,
        counts,
        allLabel: 'All priorities',
        onChange,
      })
    }

    function TypeFilter({ missions, value, onChange }) {
      const counts = {}
      for (const mission of missions) {
        if (mission.type) counts[mission.type] = (counts[mission.type] ?? 0) + 1
      }
      return h(ChecklistFilter, {
        label: 'Type',
        value,
        options: TYPE_OPTIONS.map((option) => option.id),
        labels: TYPE_LABELS,
        counts,
        allLabel: 'All types',
        onChange,
      })
    }

    function EpicFilter({ missions, value, onChange }) {
      const counts = {}
      for (const mission of missions) {
        if (mission.epic) counts[mission.epic] = (counts[mission.epic] ?? 0) + 1
      }
      return h(ChecklistFilter, {
        label: 'Epic',
        value,
        options: epicOptions(missions),
        counts,
        allLabel: 'All epics',
        onChange,
      })
    }

    function ProjectFilter({ missions, value, onChange }) {
      const counts = {}
      const labels = {}
      for (const mission of missions) {
        const id = mission.project ?? NO_PROJECT
        counts[id] = (counts[id] ?? 0) + 1
        labels[id] = mission.project ? (mission.projectName ?? mission.project) : 'No repository'
      }
      return h(ChecklistFilter, {
        label: 'Repository',
        value,
        options: projectOptions(missions).map((project) => project.id),
        labels,
        counts,
        allLabel: 'All repositories',
        onChange,
      })
    }

    /** Native select under a styled label, next to Refresh. */
    function ThemeSelect({ value, onChange }) {
      const current = THEMES.find((theme) => theme.id === value) ?? THEMES[0]
      return h('label', { className: 'missions-theme' },
        h('span', { className: 'missions-theme-label' }, 'Theme'),
        h('span', { className: 'missions-theme-value', title: current.label }, current.label),
        h('svg', { width: 9, height: 9, viewBox: '0 0 10 10', fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, 'aria-hidden': 'true' },
          h('path', { d: 'M2.5 4 5 6.5 7.5 4' }),
        ),
        h('select', {
          'aria-label': 'Theme',
          value,
          onChange: (event) => onChange(event.target.value),
        }, THEMES.map((theme) => h('option', { key: theme.id, value: theme.id }, theme.label))),
      )
    }

    /** A boolean filter as a switch, pushed to the right of the bar. */
    function Switch({ label, checked, onChange, disabled = false }) {
      return h('button', {
        type: 'button',
        role: 'switch',
        'aria-checked': checked ? 'true' : 'false',
        className: 'missions-switch',
        disabled,
        onClick: () => { if (!disabled) onChange(!checked) },
      },
        h('span', { className: 'missions-switch-track', 'aria-hidden': 'true' },
          h('span', { className: 'missions-switch-thumb' }),
        ),
        h('span', { className: 'missions-switch-label' }, label),
      )
    }

    /**
     * What holds a mission without the label: its incoming `Blocks` links.
     *
     * The links are the panel's own read of the dependency's state, so the
     * entry names the mission, the state it waits at, and opens its ticket: a
     * blocker is another mission, and the reader may have to go and unblock it.
     */
    function BlockedBy({ blockers }) {
      const one = blockers.length === 1
      return h('div', { className: 'missions-blocked-by' },
        h('span', { className: 'missions-blocked-label' },
          one ? 'Bloquée par cette mission' : 'Bloquée par ces missions',
        ),
        h('ul', { className: 'missions-blocked-by-list' },
          blockers.map((blocker) => h('li', { className: 'missions-blocked-by-item', key: blocker.key },
            blocker.url
              ? h('a', {
                  className: 'missions-blocked-by-link',
                  href: blocker.url,
                  target: '_blank',
                  rel: 'noreferrer',
                  title: blocker.title,
                }, blocker.key)
              : h('span', { title: blocker.title }, blocker.key),
            h('span', { className: 'missions-blocked-by-state' }, STATE_LABELS[blocker.state] ?? blocker.state),
          )),
        ),
      )
    }

    /**
     * The reason of a block, as the ticket holds it: who wrote it, when, what.
     *
     * The list carries it (the host reads the ticket's newest comment), and a
     * write carries it too, straight from the answer. `empty` and `unavailable`
     * say why no text is shown; a blocked mission with no reason at all keeps
     * the label's own hint.
     */
    function BlockedReason({ reason }) {
      if (!reason) {
        return h('p', { className: 'missions-blocked-hint' },
          'Le label `blocked` est posé sur le ticket ; sa raison est en commentaire.',
        )
      }
      if (reason.state === 'found') {
        const meta = `${reason.author || 'Commentaire du ticket'}${reason.createdAt ? ` · ${relativeAge(reason.createdAt)}` : ''}`
        return h('div', { className: 'missions-blocked-reason' },
          h('div', { className: 'missions-blocked-reason-meta' }, meta),
          h('p', { className: 'missions-blocked-reason-text' }, reason.body),
          reason.url
            ? h('a', {
                className: 'missions-blocked-reason-link',
                href: reason.url,
                target: '_blank',
                rel: 'noreferrer',
              }, 'Voir le commentaire')
            : null,
        )
      }
      return h('p', { className: 'missions-blocked-reason-note' },
        reason.state === 'empty'
          ? "Aucun commentaire sur le ticket : la raison n'y est pas écrite."
          : "Raison illisible pour l'instant ; nouvelle tentative au prochain rafraîchissement.",
      )
    }

    /**
     * The list: the chassis (search, filters, refresh) stays mounted while a
     * read runs, so the command never vanishes under the hand. The body says
     * what the read is doing; a failed read says nothing here because the
     * panel's banner speaks for it — and the icon is gone, since the banner
     * carries the retry.
     */
    /**
     * The list's batch archive: one button, two clicks, no dialog. The arm is
     * kept in a ref — the second click must see the first click's decision even
     * before React re-renders the label — and the state only paints it. The
     * armed state carries the signature of the keys it names: when the list
     * changes (a filter, a search, a silent refresh, the 60 s tick), the next
     * click arms the new list instead of sending the old one.
     */
    function ArchiveBatchButton({ keys = [], signature = '', onConfirm }) {
      // One state for the whole gesture — arm, busy, note — so the list below
      // the toolbar has one hook whose order stays put.
      const [gesture, setGesture] = React.useState({ arm: null, busy: false, note: null })
      const armRef = React.useRef(null)
      const count = keys.length
      const armed = count > 0 && gesture.arm !== null && gesture.arm.signature === signature
      const label = gesture.busy
        ? 'Archiving…'
        : armed
          ? `Confirm — archive ${count} mission${count === 1 ? '' : 's'}`
          : `Archive ${count} mission${count === 1 ? '' : 's'}`
      // The arm's note follows the list it was written for; the result's note
      // (signature null) outlives the rows it removed and says what refused.
      const note = gesture.note && (gesture.note.signature === null || gesture.note.signature === signature)
        ? gesture.note
        : null

      const activate = async () => {
        if (count === 0 || gesture.busy) {
          return
        }
        const armedNow = armRef.current
        // The first click only arms: it says where the folders go, sends
        // nothing, and counts nothing. A click on a list that changed since the
        // arm re-arms the new list instead of confirming a selection nobody
        // sees any more.
        if (armedNow === null || armedNow.signature !== signature) {
          armRef.current = { signature, keys }
          setGesture({
            arm: { signature, keys },
            busy: false,
            note: {
              signature,
              error: false,
              text: `This moves ${count} mission folder${count === 1 ? '' : 's'} to missions/archives/. Click again to confirm.`,
            },
          })
          return
        }
        armRef.current = null
        setGesture({ arm: null, busy: true, note: null })
        try {
          const { archived, refused } = await onConfirm(keys)
          setGesture({
            arm: null,
            busy: false,
            note: refused.length === 0
              ? {
                  signature: null,
                  error: false,
                  text: `Archived ${archived.length} mission folder${archived.length === 1 ? '' : 's'} to missions/archives/.`,
                }
              : {
                  signature: null,
                  error: true,
                  text: `Archived ${archived.length} of ${archived.length + refused.length}; ${refused.length} refused: ${refused.map((entry) => `${entry.key} (${entry.error})`).join('; ')}`,
                },
          })
        } catch (error) {
          // A failed request removes nothing: the note says so, and the button
          // is ready to arm again.
          setGesture({ arm: null, busy: false, note: { signature: null, error: true, text: `Archive failed: ${error?.message ?? error}` } })
        }
      }

      return h('div', { className: 'missions-batch' },
        h('button', {
          type: 'button',
          className: `missions-batch-btn${armed ? ' missions-batch-btn--armed' : ''}`,
          title: label,
          'aria-label': label,
          onClick: activate,
          disabled: gesture.busy || count === 0,
          'aria-busy': gesture.busy ? 'true' : 'false',
        },
          h('svg', { width: 13, height: 13, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, 'aria-hidden': 'true' },
            armed
              ? h('path', { d: 'M3 8.5 6.5 12 13 4.5', strokeLinecap: 'round', strokeLinejoin: 'round' })
              : h(React.Fragment, null,
                  h('path', { d: 'M2 5h12v2H2z' }),
                  h('path', { d: 'M3.5 7v5.5h9V7' }),
                  h('path', { d: 'M6.5 9.5h3', strokeLinecap: 'round' }),
                ),
          ),
          armed ? `Confirm (${count})` : `Archive (${count})`,
        ),
        note
          ? h('p', {
              className: `missions-batch-note${note.error ? ' missions-batch-note--error' : ''}`,
              role: 'status',
            }, note.text)
          : null,
      )
    }

    /**
     * The band: the counts of the rows the list shows, one segment per state.
     *
     * It *is* the tab's Status filter — the outline has no room for a select —
     * so the counts follow the filters and the field, and the status selection
     * itself stays out of them: picking a state must leave the other segments
     * readable. `perimeter` holds the states to show (the portfolio's), so a
     * state the filters exclude keeps its segment, named, in the workflow's
     * order, with a zero. A click toggles one state; the values keep that same
     * order, which is what the drawer and the rest of the panel read.
     */
    function StateBand({ missions = [], perimeter = missions, value = null, onChange = () => {} }) {
      const options = stateOptions(perimeter, { allowDone: false })
      if (options.length === 0) return null
      const counts = new Map(options.map((state) => [state, 0]))
      for (const mission of missions) {
        const state = stateFilterValue(mission.state)
        if (counts.has(state)) counts.set(state, counts.get(state) + 1)
      }
      const selected = Array.isArray(value) ? value : value ? [value] : []
      const toggle = (state) => {
        const next = selected.includes(state)
          ? selected.filter((entry) => entry !== state)
          : [...selected, state]
        const ordered = stateOptions(perimeter, { allowDone: false }).filter((entry) => next.includes(entry))
        onChange(ordered.length === 0 ? null : ordered)
      }
      return h('div', { className: 'missions-band' },
        h('div', { className: 'missions-band-track', role: 'group', 'aria-label': 'Open missions by state' },
          options.map((state) => h('button', {
            type: 'button',
            key: state,
            className: 'missions-band-seg',
            'data-state': state,
            'data-active': selected.includes(state) ? 'true' : 'false',
            'aria-pressed': selected.includes(state) ? 'true' : 'false',
            style: { flexGrow: String(counts.get(state)) },
            title: `${STATE_LABELS[state] ?? state} — ${counts.get(state)} open`,
            onClick: () => toggle(state),
          },
            h('span', { className: 'missions-band-name' }, STATE_LABELS[state] ?? state),
            h('span', { className: 'missions-band-n' }, String(counts.get(state))),
          )),
        ),
      )
    }

    /** The DOM id an ARIA attribute can name: `mission:MIS-2` is not one. */
    function outlineDomId(id) {
      return `missions-wb-${String(id ?? '').replace(/[^a-zA-Z0-9_-]+/g, '-')}`
    }

    /**
     * The workbench: one field and one two-level tree, nothing beside it.
     *
     * It is generic on purpose: it receives groups of rows, a cursor, the
     * actions and two renders, and reads no mission's fields. What is a
     * result, in what order, and with which count belongs to `lib/view.js`; a
     * second outline would receive its own groups and its own renders.
     */
    function Workbench({
      groups = [],
      query = '',
      onQuery = () => {},
      onQueryEnd = () => {},
      cursor = null,
      onCursor = () => {},
      onActivate = () => {},
      onAction = () => {},
      actions = [],
      // A drawer already open beside the tree owns the keyboard's escapes: it
      // closes first, and the query it was showing is the next one's business.
      drawerOpen = false,
      theme = 'default',
      label = 'Missions outline',
      placeholder = 'Search a key, a title, a checklist line…',
      loading = false,
      failed = false,
      emptyText = 'No mission matches these filters.',
      filters = null,
      header = null,
      footer = null,
      renderRow = () => null,
      renderGroup = () => null,
      // A flat list renders its rows straight under the tree, with no group
      // header: the Missions tab is one list since the pins arrived.
      flat = false,
      // The order of the rows inside each group, applied after the match: a
      // pinned mission stays first under a query too (D4).
      orderRows = null,
    }) {
      const field = React.useRef(null)
      // The field is reachable from anywhere in the panel: the platform's own
      // shortcut opens it, and the browser keeps its find-in-page untouched.
      React.useEffect(() => {
        if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return undefined
        const onShortcut = (event) => {
          if (!(event.metaKey || event.ctrlKey) || String(event.key).toLowerCase() !== 'k') return
          event.preventDefault()
          field.current?.focus()
        }
        document.addEventListener('keydown', onShortcut)
        return () => document.removeEventListener('keydown', onShortcut)
      }, [])

      const matched = matchOutline(groups, query)
      // The rows a query keeps are still ordered by their group's own order:
      // the pins are lifted here, after the match, so the count never changes.
      const result = orderRows === null
        ? matched
        : { ...matched, groups: matched.groups.map((group) => ({ ...group, rows: orderRows(group.rows) })) }
      const offered = matchActions(actions, query)
      const entries = outlineEntries(result, offered)
      const count = outlineCount(result, { esc: String(query ?? '').trim() !== '', actions: offered.length })
      const current = entries.find((entry) => entry.id === cursor) ?? null

      const move = (delta) => {
        if (entries.length === 0) return
        const at = current === null ? -1 : entries.indexOf(current)
        const next = at < 0
          ? (delta > 0 ? 0 : entries.length - 1)
          : Math.max(0, Math.min(entries.length - 1, at + delta))
        onCursor(entries[next])
      }

      // Highlighting and opening are two gestures: the arrows move the cursor,
      // a click or Enter asks for the mission the row names.
      const open = (entry) => {
        onCursor(entry)
        onActivate(entry)
      }

      // Arrow keys walk the visible rows, Enter opens the highlighted one and
      // Escape empties the query without leaving the tree.
      const onKeyDown = (event) => {
        if (event.target && typeof event.target.closest === 'function' && event.target.closest('.missions-drawer')) return
        if (event.key === 'ArrowDown') {
          event.preventDefault()
          move(1)
        } else if (event.key === 'ArrowUp') {
          event.preventDefault()
          move(-1)
        } else if (event.key === 'Escape') {
          if (drawerOpen) return
          if (String(query ?? '') !== '') {
            event.preventDefault()
            onQuery('')
            onQueryEnd('')
          }
        } else if (event.key === 'Enter' && current !== null) {
          event.preventDefault()
          if (current.kind === 'action') onAction(current.action, current)
          else onActivate(current)
        }
      }

      return h('div', { className: 'missions-workbench', 'data-theme': theme, onKeyDown },
        h('div', { className: 'missions-wb-column' },
          h('div', { className: 'missions-wb-field' },
            h('span', { className: 'missions-wb-kbd', 'aria-hidden': 'true' }, '⌘K'),
            h('input', {
              ref: field,
              type: 'search',
              className: 'missions-wb-input',
              value: query,
              placeholder,
              spellCheck: false,
              autoComplete: 'off',
              'aria-label': label,
              'aria-describedby': 'missions-wb-count',
              'aria-controls': 'missions-outline',
              'aria-activedescendant': current === null ? undefined : outlineDomId(current.id),
              onChange: (event) => onQuery(event.target.value),
              onBlur: (event) => onQueryEnd(event.target.value),
            }),
            h('span', {
              className: 'missions-wb-count',
              id: 'missions-wb-count',
              'aria-live': 'polite',
              'data-query': String(query ?? '') === '' ? 'false' : 'true',
            }, count),
          ),
          filters,
          header,
          loading
            ? h(PanelLoader, { theme })
            : failed
              ? h('p', { className: 'missions-wb-failed' }, 'The read failed. The tree keeps what it had.')
              : entries.length === 0
                ? h('p', { className: 'missions-wb-empty' }, emptyText)
                : h('div', {
                    className: 'missions-wb-tree',
                    id: 'missions-outline',
                    role: 'tree',
                    'aria-label': `${label}: results`,
                  },
                    offered.length > 0
                      ? h('div', { className: 'missions-wb-actions', role: 'group', 'aria-label': 'Actions' },
                          h('span', { className: 'missions-wb-actions-head' }, 'Actions'),
                          offered.map((action) => h('button', {
                            type: 'button',
                            key: action.id,
                            id: outlineDomId(`action:${action.id}`),
                            className: 'missions-wb-action',
                            role: 'treeitem',
                            'aria-level': 1,
                            'aria-selected': current !== null && current.id === `action:${action.id}` ? 'true' : 'false',
                            onClick: () => onAction(action, current),
                          }, action.label)),
                        )
                      : null,
                    result.groups.map((group) => {
                      const key = group.id === '' ? 'no-epic' : group.id
                      const rowItem = (row) => {
                        const missionKey = row.row.key ?? row.row.id
                        const entry = { id: `mission:${missionKey}`, kind: 'mission', row: row.row, anchors: row.anchors, hidden: row.hidden }
                        return h('div', { className: 'missions-wb-row', role: 'none', key: missionKey },
                          renderRow({
                            entry,
                            rowId: outlineDomId(`mission:${missionKey}`),
                            selected: current !== null && current.id === entry.id,
                            onSelect: () => onCursor(entry),
                            onOpen: () => open(entry),
                          }),
                        )
                      }
                      // A pin keeps its mission in sight while the tree scrolls:
                      // the flat list already lifts the pinned rows to its head,
                      // so their leading run is the one sticky block — a pin a
                      // blocker pushed down no longer sticks alone.
                      const pinned = []
                      if (flat) {
                        for (const row of group.rows) {
                          if (row.row?.pinned !== true) break
                          pinned.push(row)
                        }
                      }
                      const loose = flat ? group.rows.slice(pinned.length) : group.rows
                      const rows = h('div', {
                        className: flat ? 'missions-wb-rows missions-wb-rows--flat' : 'missions-wb-rows',
                        role: 'group',
                        'aria-label': group.label,
                        key,
                      },
                        pinned.length > 0
                          ? h('div', { className: 'missions-wb-pins', role: 'group', 'aria-label': 'Pinned missions', key: 'pins' }, pinned.map(rowItem))
                          : null,
                        loose.map(rowItem),
                      )
                      // A flat list has no group to announce: no header row, no
                      // epic entry in the keyboard's list.
                      if (flat) return rows
                      return h('div', { className: 'missions-wb-group', key: `${key}-group` },
                        renderGroup({
                          group,
                          rowId: outlineDomId(`epic:${group.id}`),
                          selected: current !== null && current.id === `epic:${group.id}`,
                          onSelect: () => onCursor({ id: `epic:${group.id}`, kind: 'epic', group, anchors: [], hidden: 0 }),
                        }),
                        rows,
                      )
                    }),
                  ),
          footer,
        ),
      )
    }

    /** One mission in the tree: key, title, age, and the lines that matched. */
    function MissionOutlineRow({ entry, rowId, selected, onSelect = () => {}, onOpen = () => {} }) {
      const mission = entry.row.mission ?? entry.row
      const pinned = entry.row.pinned === true || mission.pinned === true
      const counts = entry.row.counts ?? { total: 0, checked: 0 }
      const points = pointsText(mission.points)
      return h('div', {
        className: 'missions-tree-row',
        id: rowId,
        role: 'treeitem',
        'aria-level': 1,
        'aria-selected': selected ? 'true' : 'false',
        'data-state': mission.state,
        'data-selected': selected ? 'true' : 'false',
        'data-pinned': pinned ? 'true' : 'false',
        'data-match': entry.kind,
        tabIndex: -1,
        title: `${mission.key} — ${STATE_LABELS[mission.state] ?? mission.state}`,
        onClick: onOpen,
        onKeyDown: (event) => {
          if (event.key !== 'Enter' && event.key !== ' ') return
          event.preventDefault()
          onSelect()
        },
      },
        h('span', { className: 'missions-tree-prio' },
          h(PriorityMark, { priority: mission.priority })),
        // A pin is a local preference, not a field: the mark says it without
        // taking the click or the focus from the row.
        pinned
          ? h('svg', {
              className: 'missions-tree-pin',
              viewBox: '0 0 16 16',
              width: 9,
              height: 9,
              role: 'img',
              'aria-label': 'Pinned',
              focusable: 'false',
            }, h('path', {
              d: PIN_MARK_PATH,
              fill: 'none',
              stroke: 'currentColor',
              strokeWidth: 1.8,
              strokeLinecap: 'round',
              strokeLinejoin: 'round',
            }))
          : null,
        points ? h('span', { className: 'missions-tree-points' }, points) : null,
        h('span', { className: 'missions-tree-key' }, mission.key),
        // The epic is a reference cell, not a group: its key only, empty when
        // the mission has none, so the column never disappears from a row.
        h('span', { className: 'missions-tree-epic-ref' }, epicParts(mission.epic).key),
        h('span', { className: 'missions-tree-title' }, clipTitle(mission.title)),
        mission.blocked ? h('span', { className: 'missions-tree-blocked' }, 'blocked') : null,
        h('span', { className: 'missions-tree-age' }, relativeAge(mission.updatedAt)),
        entry.anchors.length > 0
          ? h('div', { className: 'missions-tree-anchors' },
              entry.anchors.map((line, index) => h('div', { className: 'missions-tree-anchor', key: index },
                h('span', { className: 'missions-tree-anchor-mark', 'aria-hidden': 'true' }, line.state === 'checked' ? '✓' : '·'),
                h('span', { className: 'missions-tree-anchor-text' }, line.text),
                index === 0 && counts.total > 0
                  ? h('span', { className: 'missions-tree-anchor-count' }, `checklist ${counts.checked} / ${counts.total}`)
                  : null,
              )),
            )
          : null,
        entry.hidden > 0 ? h('div', { className: 'missions-tree-overflow' }, `+${entry.hidden}`) : null,
      )
    }

    function scopedOutline({ missions, filters, checklists, allowDone }) {
      // The list is flat: every filter but the query — the field has its own
      // matcher, and that matcher crosses the checklist, which is not a
      // mission field. The epic is a reference cell now, not a group.
      const scoped = sortMissions(filterMissions(missions, { ...filters, query: '', allowDone }))
      // A blocked mission never opens before the dependency holding it: the
      // rule outranks the pin, so it runs once the pins are lifted.
      const lifted = pinnedFirst(scoped.map((mission) => {
        const index = checklists === null ? null : checklists[mission.key] ?? null
        return {
          id: mission.key,
          key: mission.key,
          title: mission.title,
          group: '',
          groupLabel: '',
          pinned: mission.pinned === true,
          mission,
          lines: index?.lines ?? [],
          counts: index?.counts ?? { total: 0, checked: 0, partial: 0, open: 0 },
        }
      }))
      const rows = respectBlockers(lifted, { blockersOf: (row) => row.mission.blockers })
      // One anonymous group: no label, so no epic ever answers as a result
      // and no mission is context. The pins are lifted again by `orderRows`,
      // under a query as well.
      const treeGroups = [{ id: '', label: '', rows }]
      return { scoped, treeGroups }
    }

    function MissionsView({
      missions,
      query,
      onQuery,
      onSearchEnd = () => {},
      filters,
      onFilter,
      onClear,
      onSelect,
      theme,
      loading,
      failed,
      onRefresh,
      // Only the Missions tab passes it: Done and the dashboard render no
      // creation button, and no view creates a mission by accident.
      onNew = null,
      emptyText = 'No open missions assigned to you.',
      archiveAll = null,
      checklists = null,
      // The drawer is the panel's, on the far side of this view: the tree only
      // needs to know one is open, so its own Escape leaves the query alone.
      selected = null,
      actions = [],
      onAction = () => {},
      allowDone = false,
      label = 'Missions outline',
      footLabel = 'open',
    }) {
      // The tree's one selection: the cursor names the highlighted row by id,
      // and stays where it is while the drawer describes it. The cursor never
      // follows the query by itself, so a query that still shows the row does
      // not move it.
      const [cursor, setCursor] = React.useState(null)

      const active = hasActiveFilters(filters)

      const refreshButton = failed
        ? null
        : h('button', {
            type: 'button',
            className: 'missions-icon-btn',
            'aria-label': 'Refresh',
            'data-tip': 'Refresh',
            onClick: onRefresh,
            disabled: loading,
            'aria-busy': loading ? 'true' : 'false',
          }, h(RefreshIcon, { theme }))
      const newButton = onNew === null
        ? null
        : h('button', {
            type: 'button',
            className: 'missions-icon-btn',
            'aria-label': 'Create a mission',
            'data-tip': 'Create a mission',
            onClick: onNew,
          }, h(PlusIcon, { theme }))

      const { scoped, treeGroups } = scopedOutline({ missions, filters, checklists, allowDone })
      // The band counts what the list shows, its own status selection
      // excepted: the same chain runs once more with that dimension
      // neutralized, and the field's matcher keeps its keys.
      const counting = scopedOutline({
        missions,
        filters: { ...filters, state: null },
        checklists,
        allowDone,
      })
      const countedMissions = outlineEntries(matchOutline(counting.treeGroups, query))
        .filter((entry) => entry.kind === 'mission')
        .map((entry) => entry.row.mission)

      const archiveKeys = archiveAll === null
        ? []
        : outlineEntries(matchOutline(treeGroups, query), matchActions(actions, query))
          .filter((entry) => entry.kind === 'mission')
          .map((entry) => entry.row.mission.key)
      const archiveButton = archiveAll === null
        ? null
        : h(ArchiveBatchButton, {
            keys: archiveKeys,
            signature: archiveKeys.slice().sort().join('\n'),
            onConfirm: archiveAll.onConfirm,
          })

      const filtersRow = h('div', { className: 'missions-filters' },
        // The band is the tree's status filter: a select would say the same
        // thing, wider, above a list that already shows every state.
        h(TypeFilter, {
          missions,
          value: filters.type,
          onChange: (value) => onFilter('type', value),
        }),
        h(EpicFilter, {
          missions,
          value: filters.epic,
          onChange: (value) => onFilter('epic', value),
        }),
        h(ProjectFilter, {
          missions,
          value: filters.project,
          onChange: (value) => onFilter('project', value),
        }),
        h(PriorityFilter, {
          missions,
          value: filters.priority,
          onChange: (value) => onFilter('priority', value),
        }),
        active ? h('button', { type: 'button', className: 'missions-clear', onClick: onClear }, 'Clear') : null,
        h(Switch, {
          label: 'Missing',
          checked: filters.missing === 'any',
          onChange: (checked) => onFilter('missing', checked ? 'any' : null),
        }),
      )

      const trackQuery = (value) => {
        const text = String(value ?? '')
        onSearchEnd(text)
        if (text.trim() === '') return
        const result = matchOutline(treeGroups, text)
        track('search.q', searchBucket(text))
        track('search.family', outlineFamily(result, matchActions(actions, text).length))
        if (outlineEntries(result, []).length === 0) track('preview.kind', 'none')
      }

      const moveCursor = (entry) => {
        setCursor(entry.id)
        // An action is a gesture, not a place: it takes the cursor and
        // leaves the rest of the list where it was.
        if (entry.kind !== 'mission') return
        track('preview.kind', 'mission')
      }

      const activate = (entry) => {
        if (entry.kind === 'mission') onSelect(entry.row.mission, 'row')
      }

      return h('div', { className: 'missions-tree-view' },
        h('div', { className: 'missions-toolbar', 'data-tree': 'true' },
          h('div', { className: 'missions-toolbar-top' },
            h('span', { className: 'missions-toolbar-label' }, 'Outline'),
            refreshButton,
            newButton,
            archiveButton,
          ),
        ),
        h(Workbench, {
          groups: treeGroups,
          // The epic no longer heads a group: the rows sit straight under
          // the tree, and a pin keeps them first under a query too.
          flat: true,
          orderRows: (entries) => respectBlockers(
            pinnedFirst(entries, (entry) => entry.row?.pinned === true),
            {
              keyOf: (entry) => entry.row?.key,
              blockersOf: (entry) => entry.row?.mission?.blockers,
            },
          ),
          label,
          query,
          onQuery,
          onQueryEnd: trackQuery,
          cursor,
          onCursor: moveCursor,
          onActivate: activate,
          onAction,
          actions,
          drawerOpen: selected !== null,
          theme,
          loading,
          failed,
          emptyText,
          filters: h('div', { className: 'missions-wb-filters' }, filtersRow),
          header: h(StateBand, {
            missions: countedMissions,
            perimeter: missions,
            value: filters.state,
            onChange: (value) => onFilter('state', value),
          }),
          footer: h('div', { className: 'missions-wb-foot' },
            h('span', null, `${scoped.length} ${footLabel}`),
          ),
          renderRow: (props) => h(MissionOutlineRow, props),
        }),
      )
    }

    function DrawerRow({ label, value, children }) {
      // The test renderer hands an empty array where React hands no children.
      const hasChildren = children !== undefined && children !== null
        && !(Array.isArray(children) && children.length === 0)
      if (!hasChildren && (value === null || value === undefined || value === '')) return null
      return h(React.Fragment, null, h('dt', null, label), h('dd', null, hasChildren ? children : value))
    }

    /** Read-only checklist: the file is written by the agent, the panel shows it. */
    function ChecklistBlocks({ blocks }) {
      return h('div', { className: 'missions-checklist-body', tabIndex: 0 },
        blocks.map((block, index) => {
          if (block.type === 'heading') {
            return h('div', {
              key: index,
              className: block.level <= 2 ? 'missions-checklist-title' : 'missions-checklist-subtitle',
            }, block.text)
          }
          if (block.type === 'item') {
            const checked = block.state === 'partial' ? 'mixed' : block.state === 'checked'
            return h('div', { key: index, className: 'missions-checklist-item', 'data-state': block.state },
              h('span', { className: 'missions-checklist-box', role: 'checkbox', 'aria-checked': checked, 'aria-disabled': 'true', 'aria-label': block.state === 'checked' ? 'checked' : block.state === 'partial' ? 'not exercised' : 'open' }),
              h('span', { className: 'missions-checklist-text' }, block.text),
            )
          }
          if (block.type === 'bullet') {
            return h('div', { key: index, className: 'missions-checklist-bullet' }, `• ${block.text}`)
          }
          return h('p', { key: index, className: 'missions-checklist-note' }, block.text)
        }),
      )
    }

    /**
     * The panel's confirmation: a dialog that names what the gesture moves or
     * deletes, with the gesture's own word on the button that does it. The
     * browser's `window.confirm` is never used here — it cannot name the folder,
     * the branch or the worktrees.
     */
    function ConfirmDialog({ title, confirmLabel, danger = false, busy = false, confirmDisabled = false, onCancel, onConfirm, children }) {
      return h('div', { className: 'missions-confirm', role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
        h('div', { className: 'missions-confirm-box' },
          h('h3', { className: 'missions-confirm-title' }, title),
          h('div', { className: 'missions-confirm-body' }, children),
          h('div', { className: 'missions-confirm-actions' },
            h('button', { type: 'button', className: 'missions-btn', onClick: onCancel, disabled: busy }, 'Cancel'),
            h('button', {
              type: 'button',
              className: danger ? 'missions-btn missions-confirm-danger' : 'missions-btn missions-confirm-primary',
              onClick: onConfirm,
              disabled: busy || confirmDisabled,
            }, busy ? 'Working…' : confirmLabel),
          ),
        ),
      )
    }

    function MissionDrawer({ mission, services, workspaceId, workspaceRoot, origin = 'missions', onOpenFullMission, onClose, onSaved, onProjectSaved, onPrioritySaved, onPointsSaved, onPinSaved, onArchived, theme }) {
      const [note, setNote] = React.useState(null)
      // A declared branch always wins; otherwise show the convention's name.
      // It stays a suggestion: only Save writes it to mission.yml.
      const [branch, setBranch] = React.useState(branchFieldValue(mission))
      const [base, setBase] = React.useState(mission.base ?? '')
      const [saving, setSaving] = React.useState(false)
      const [declareNote, setDeclareNote] = React.useState(null)
      // The journal is read when the drawer opens: it is a local file, not part
      // of the tracker list, and it changes between two visits.
      const [journal, setJournal] = React.useState(null)
      // The checklist is read with the journal, for the same reason: it is a
      // local file that changes between two visits.
      const [checklist, setChecklist] = React.useState(null)
      // Which tab of the drawer is showing: the drawer rests on the details.
      const [section, setSection] = React.useState('details')
      // Blocked is a label of the tracker, not a field of the panel: the switch
      // shows the label, and the write goes through the host. A mission may
      // also be held by a dependency alone, so `blockedByLabel` is what the
      // switch reads, and `blockers` is the other cause. An older host answer
      // may carry the mark without the flag: `blocked` alone still means the
      // label then.
      const labelBlocked = (value) => value.blockedByLabel ?? Boolean(value.blocked)
      const [blockedNow, setBlockedNow] = React.useState(labelBlocked(mission))
      const [armedBlock, setArmedBlock] = React.useState(false)
      const [reason, setReason] = React.useState('')
      const [writingBlock, setWritingBlock] = React.useState(false)
      const [blockNote, setBlockNote] = React.useState(null)
      // The reason of the block comes with the list — the ticket's newest
      // comment, read by the host. A write keeps it current without a new read.
      const [blockedReason, setBlockedReason] = React.useState(mission.blockedReason ?? null)
      // Priority is a tracker field, not a declaration: the select shows the
      // last answer and the write goes through the host, like the blocked label.
      const [priorityNow, setPriorityNow] = React.useState(mission.priority ?? null)
      const [writingPriority, setWritingPriority] = React.useState(false)
      const [priorityNote, setPriorityNote] = React.useState(null)
      // Points are a tracker field too: the select shows the last answer and
      // the write goes through the host, on the scale the panel declares.
      const [pointsValue, setPointsValue] = React.useState(mission.points ?? null)
      const [writingPoints, setWritingPoints] = React.useState(false)
      const [pointsNote, setPointsNote] = React.useState(null)
      // A pin is a reading preference of this checkout, not a tracker field:
      // the button shows the last answer and the write goes through the host,
      // which owns `missions/pins.yml`.
      const [pinnedNow, setPinnedNow] = React.useState(mission.pinned === true)
      const [writingPin, setWritingPin] = React.useState(false)
      const [pinNote, setPinNote] = React.useState(null)
      // The stamp counts successful writes, not the note: the note is cleared
      // as soon as the refreshed list lands, and an animation keyed on it would
      // be cut after one frame. The count only grows on a success, so opening
      // the drawer and a refusal stamp nothing.
      const [pinStamp, setPinStamp] = React.useState(0)
      // Closing the local checkout deletes the branch: the panel's modal asks
      // first, and only its confirm sends the key. The host re-checks
      // everything before touching anything.
      const [confirmClose, setConfirmClose] = React.useState(false)
      const [closing, setClosing] = React.useState(false)
      const [closeNote, setCloseNote] = React.useState(null)
      // Archiving moves the folder, nothing is deleted: the panel's modal names
      // the folder and its destination, so a stray click never moves a mission.
      const [confirmArchive, setConfirmArchive] = React.useState(false)
      const [archiving, setArchiving] = React.useState(false)
      const [archiveNote, setArchiveNote] = React.useState(null)
      // The Tolgee import: the report stays on screen, the XLIFF is written in
      // the mission folder. Only a project declaring `translations` shows it.
      const [tolgeeNote, setTolgeeNote] = React.useState(null)
      const [tolgeeKeys, setTolgeeKeys] = React.useState(null)
      const [tolgeeUntranslated, setTolgeeUntranslated] = React.useState([])
      const [importingTolgee, setImportingTolgee] = React.useState(false)
      // The repository is a declaration too, but it is one choice: it decides
      // the checkout a session runs in, so the drawer writes it alone.
      const [projectNow, setProjectNow] = React.useState(mission.project ?? '')
      const [writingProject, setWritingProject] = React.useState(false)
      const [projectNote, setProjectNote] = React.useState(null)
      // The rare gestures live in one named menu, opened by `More` and closed by
      // Escape before the drawer itself. Last in the state order so the slots
      // above never move.
      const [moreOpen, setMoreOpen] = React.useState(false)
      // The linked checkouts the close modal names, read from the workspace
      // scan when the danger opens; null while the read is in flight.
      const [closeWorktrees, setCloseWorktrees] = React.useState(null)
      const [closeScanError, setCloseScanError] = React.useState(null)
      // A pin already on its way: the rendered `writingPin` lags one event
      // behind, so the guard is a ref the key and the button both read.
      const writingPinRef = React.useRef(false)

      React.useEffect(() => {
        let alive = true
        fetch(`${JOURNAL_URL}?key=${encodeURIComponent(mission.key)}&project=${encodeURIComponent(mission.project ?? '')}`, { headers: { accept: 'application/json' } })
          .then((response) => response.json())
          .then((data) => { if (alive) setJournal(data) })
          .catch(() => { if (alive) setJournal({ exists: false, source: '', error: true }) })
        fetch(`${CHECKLIST_URL}?key=${encodeURIComponent(mission.key)}&project=${encodeURIComponent(mission.project ?? '')}`, { headers: { accept: 'application/json' } })
          .then((response) => {
            if (!response.ok) throw new Error(String(response.status))
            return response.json()
          })
          .then((data) => { if (alive) setChecklist(data) })
          .catch(() => { if (alive) setChecklist({ exists: false, source: '', error: true }) })
        return () => { alive = false }
      }, [mission.key, mission.folder])

      // A refreshed list carries the tracker's answer: the switch follows the
      // label, and the reason follows the read.
      React.useEffect(() => {
        setBlockedNow(labelBlocked(mission))
        setBlockedReason(mission.blockedReason ?? null)
        setArmedBlock(false)
        setReason('')
        setBlockNote(null)
        // A refreshed list is another mission's answer: the close modal
        // closes rather than carrying to another branch.
        setConfirmClose(false)
        setCloseNote(null)
      }, [mission.key, mission.blocked])

      // A refreshed list carries the tracker's answer: the select follows it,
      // like the blocked switch above.
      React.useEffect(() => {
        setPriorityNow(mission.priority ?? null)
        setPriorityNote(null)
      }, [mission.key, mission.priority])

      // A refreshed list carries the tracker's answer: the points select
      // follows it. The note belongs to the last write, so it stays until the
      // next one, and the write patches the same field without a new read.
      React.useEffect(() => {
        setPointsValue(mission.points ?? null)
      }, [mission.key, mission.points])

      // The pinned flag is the host's answer too: a refreshed list repaints
      // the button, and another mission is another pin.
      React.useEffect(() => {
        setPinnedNow(mission.pinned === true)
        setPinNote(null)
      }, [mission.key, mission.pinned])

      // The archive modal follows the mission shown: a refreshed row must not
      // carry the previous mission's confirmation.
      React.useEffect(() => {
        setConfirmArchive(false)
        setArchiveNote(null)
      }, [mission.key, mission.state])

      // Another mission is another diff: its Tolgee report must not linger.
      React.useEffect(() => {
        setTolgeeNote(null)
        setTolgeeKeys(null)
        setTolgeeUntranslated([])
      }, [mission.key])

      // The session lock is read by the primary, the shortcut and the note.
      const blocker = executionBlocker(mission)

      // Escape closes the menu, then the modals, then the drawer. The keyboard
      // carries the study's shortcuts: S the primary action, P the pin, A the
      // archive of a done mission, M More.
      React.useEffect(() => {
        const onKey = (event) => {
          if (event.key === 'Escape') {
            if (moreOpen) {
              setMoreOpen(false)
              return
            }
            if (confirmArchive) {
              setConfirmArchive(false)
              return
            }
            if (confirmClose) {
              setConfirmClose(false)
              return
            }
            onClose()
            return
          }
          const target = event.target
          const tag = target?.tagName
          if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) return
          if (event.metaKey || event.ctrlKey || event.altKey) return
          const key = String(event.key).toLowerCase()
          if (key === 'm') {
            event.preventDefault()
            setMoreOpen((open) => !open)
          } else if (key === 'p') {
            event.preventDefault()
            writePin()
          } else if (key === 's' && mission.state !== 'done') {
            event.preventDefault()
            runPrimary()
          } else if (key === 'a' && mission.state === 'done') {
            event.preventDefault()
            setConfirmArchive(true)
          }
        }
        document.addEventListener('keydown', onKey)
        return () => document.removeEventListener('keydown', onKey)
      }, [onClose, moreOpen, confirmArchive, confirmClose, mission.state, blocker, pinnedNow])

      // The free session plays no step: only `done` closes it, and its button
      // stays live in cadrage, before the branch exists.
      const freeBlocker = freeSessionBlocker(mission)
      const step = missionStep(mission)
      // The step session names its step; the ship step is the one the requester
      // asked to see named `ship`, not by its playbook name.
      const sessionLabel = mission.state === 'ready-for-prod'
        ? 'Start a session — ship'
        : step ? `Start a session — ${step}` : 'Start a session'
      // The review's second gesture: the primary validates, this one reads the
      // remarks. Its name is the study's — `Check feedback`, not a sentence.
      const feedbackLabel = 'Check feedback'
      // The review's third reading: the same remarks, played without knowing
      // what they say.
      const blindLabel = 'Blind review'
      // The review's own gesture: the colleagues validated the PR and the
      // session records it. It replaces the step session in `in-review`.
      const validateLabel = 'PR validated'
      // A free session answers a question without moving the ticket: its label
      // names the gesture, and the row's tooltip shows the same words.
      const freeLabel = 'Start a free session'
      // Cutting the mission's PR into a stack is the review's gesture: the
      // session reads the commits, confirms the cuts, and writes the list.
      const splitLabel = 'Split into several PRs'
      // The validation session rereads the ticket against the repository and
      // writes nothing before the requester's line-by-line accord.
      const validationLabel = 'Validate the mission'
      // A Session is named for what it plays: the mission, then the gesture.
      // The sidebar holds several Sessions of one mission side by side, so the
      // step names itself and every other gesture names its kind. The Host
      // accepts the name as an explicit title: it pins the Session, and the
      // first message no longer retitles it.
      const sessionName = (kind) => `${mission.key} · ${kind}`
      // Every prompt lives in `lib/view.js`, inlined into this bundle: the
      // drawer only picks which one a button sends.
      // A split mission declares several branches; the close modal names every
      // one of them and the linked checkouts its scan finds.
      const closeBranches = missionPairs(mission).map((pair) => pair.branch)
      const closeBranchText = closeBranches.length > 0 ? closeBranches.join(', ') : (mission.branch ?? '—')
      const openCloseModal = async () => {
        setConfirmClose(true)
        setCloseWorktrees(null)
        setCloseScanError(null)
        const branches = new Set(missionPairs(mission).map((pair) => pair.branch))
        try {
          const response = await fetch(REPOSITORIES_URL, { headers: { accept: 'application/json' } })
          const data = await response.json().catch(() => ({}))
          if (!response.ok) throw new Error(data?.error ?? `scan failed (${response.status})`)
          const rows = Array.isArray(data?.repositories) ? data.repositories : []
          setCloseWorktrees(rows
            .filter((row) => row?.kind === 'worktree' && branches.has(row.branch))
            .map((row) => ({ name: row.name, path: row.path, branch: row.branch })))
        } catch (error) {
          setCloseWorktrees([])
          setCloseScanError(error?.message ?? String(error))
        }
      }
      const prompt = missionSessionPrompt(mission)
      const feedbackPrompt = feedbackSessionPrompt(mission)
      const blindPrompt = blindReviewPrompt(mission, { workspaceRoot })
      const freePrompt = freeSessionPrompt(mission)
      const splitPrompt = splitSessionPrompt(mission)
      const validationPrompt = validationSessionPrompt(mission)

      // DSH tears the panel down the moment a session opens (`replaceMain` closes
      // it), so a note written after a successful click lives under 50 ms: long
      // enough to look like an error, far too short to read it. The happy path
      // therefore says nothing, and every failure stays one short line that the
      // drawer can still show once the gesture is over.
      const openSession = async (sessionPrompt, title) => {
        try {
          const { prefilledBy, openedBy, uiError } = await openMissionSession(services, sessionPrompt, workspaceId, workspaceRoot, title)
          if (uiError) {
            setNote(`Session not opened: ${uiError}`)
          } else if (!openedBy && !prefilledBy) {
            setNote(
              `Session created ${workspaceId ? 'in the projects workspace' : 'without a workspace'} — pick it in the sidebar.`,
            )
          }
        } catch (error) {
          setNote(`Session not opened: ${error?.message ?? error}`)
        }
      }

      const startSession = (action = 'session') => {
        track('mission.action', action)
        track('mission.session', `drawer:${origin}`)
        return openSession(prompt, sessionName(step ?? 'session'))
      }
      // The one gesture the step offers: the session outside review, the
      // colleagues' validation inside it. The shortcut S and the primary button
      // both go through here, so they cannot diverge.
      const runPrimary = () => {
        if (mission.state === 'done') {
          setConfirmArchive(true)
          return Promise.resolve()
        }
        if (blocker !== null) return Promise.resolve()
        return startSession(mission.state === 'in-review' ? 'validate' : 'session')
      }
      // Same gesture, same prefill path, other prompt: the session reads the
      // PR's remarks and hands back; the merge stays the requester's.
      const startFeedbackSession = () => {
        track('mission.action', 'feedback')
        track('mission.feedback-session')
        return openSession(feedbackPrompt, sessionName('remontées'))
      }
      const startBlindReviewSession = () => {
        track('mission.blind-review')
        return openSession(blindPrompt, sessionName('revue aveugle'))
      }
      // Same gesture again, with the prompt that plays no step and writes
      // nothing: a question, not work on the ticket.
      const startFreeSession = () => openSession(freePrompt, sessionName('question'))
      // The validation session reads the ticket and the repository, lists the
      // findings and stops: nothing is written before the requester's accord.
      const startValidationSession = () => {
        track('mission.validation-session')
        return openSession(validationPrompt, sessionName('validation'))
      }
      // The split session cuts the mission's PR into a stack: it is the only
      // session allowed to write `branches:`, and it stops before every
      // requester gesture.
      const startSplitSession = () => {
        track('mission.split-session')
        return openSession(splitPrompt, sessionName('découpage'))
      }

      // The rare gestures, named, each with the description of what it plays.
      // The menu closes before the gesture runs; the tally records the gesture
      // and the item, so the bar and the menu are told apart.
      const moreItems = [
        ...(stateInRange(mission.state, 'ready', 'in-review') && (mission.tracker === 'github' || mission.tracker === 'jira')
          ? [{ id: 'validate', label: validationLabel, description: 'Reread the ticket against the repository; nothing is written before your accord.', run: startValidationSession }]
          : []),
        ...(mission.translations && stateInRange(mission.state, 'in-progress', 'in-review')
          ? [{ id: 'tolgee', label: 'Tolgee import', description: 'Report the diff’s translation keys before importing.', run: () => importTolgee(), disabled: importingTolgee }]
          : []),
        ...(mission.state === 'in-review' && missionPairs(mission).length <= 1
          ? [{ id: 'split', label: splitLabel, description: 'Cut the mission PR into a stack of PRs.', run: startSplitSession, disabled: blocker !== null }]
          : []),
        ...(mission.url
          ? [{ id: 'tracker', label: 'Open on the tracker', description: 'Open the ticket on the tracker.', href: mission.url }]
          : []),
        ...(mission.state !== 'done'
          ? [{ id: 'free-session', label: freeLabel, description: 'Ask a question in a session that writes nothing.', run: startFreeSession, disabled: freeBlocker !== null }]
          : []),
        ...(mission.state === 'ready-for-prod'
          ? [{ id: 'close-checkout', label: 'Close the local checkout', description: 'Delete the branch and its worktrees; the host re-reads everything first.', run: () => openCloseModal(), danger: true, disabled: blocker !== null }]
          : []),
      ]

      // The host names the folder, the drawer only echoes it back: a save for a
      // key that two projects declare must land in the folder the row shows.
      const folderName = mission.folder ? String(mission.folder).split('/').filter(Boolean).at(-1) : undefined

      const saveDeclaration = async () => {
        track('mission.declare')
        setSaving(true)
        setDeclareNote(null)
        try {
          const response = await fetch(DECLARE_URL, {
            method: 'POST',
            headers: { accept: 'application/json', 'content-type': 'application/json' },
            body: JSON.stringify({ key: mission.key, folder: folderName, branch: branch.trim(), base: base.trim() }),
          })
          const data = await response.json().catch(() => ({}))
          if (!response.ok) throw new Error(data?.error ?? `save failed (${response.status})`)
          setDeclareNote({ error: false, text: `Saved in missions/${data.folder}/mission.yml — local only, nothing to commit.` })
          onSaved?.(data)
        } catch (error) {
          setDeclareNote({ error: true, text: `Save failed: ${error?.message ?? error}` })
        } finally {
          setSaving(false)
        }
      }

      const writeProject = async (next) => {
        const wanted = next === '' ? null : next
        if (wanted === (mission.project ?? null)) return
        setWritingProject(true)
        setProjectNote(null)
        try {
          const response = await fetch(DECLARE_URL, {
            method: 'POST',
            headers: { accept: 'application/json', 'content-type': 'application/json' },
            body: JSON.stringify({ key: mission.key, folder: folderName, project: wanted }),
          })
          const data = await response.json().catch(() => ({}))
          if (!response.ok) throw new Error(data?.error ?? `save failed (${response.status})`)
          setProjectNow(wanted ?? '')
          setProjectNote({
            error: false,
            text: wanted
              ? `Dépôt enregistré : ${mission.projectChoices?.find((entry) => entry.id === wanted)?.name ?? wanted}.`
              : 'Dépôt retiré : la mission reste sans dépôt.',
          })
          onProjectSaved?.({ key: mission.key, project: wanted })
        } catch (error) {
          setProjectNote({ error: true, text: `Save failed: ${error?.message ?? error}` })
        } finally {
          setWritingProject(false)
        }
      }

      const writeBlocked = async (next) => {
        const message = reason.trim()
        if (next && !message) return
        track('mission.block', next ? 'block' : 'unblock')
        setWritingBlock(true)
        setBlockNote(null)
        try {
          const response = await fetch(BLOCKED_URL, {
            method: 'POST',
            headers: { accept: 'application/json', 'content-type': 'application/json' },
            body: JSON.stringify({ key: mission.key, blocked: next, message }),
          })
          const data = await response.json().catch(() => ({}))
          if (!response.ok) throw new Error(data?.error ?? `blocked failed (${response.status})`)
          setBlockedNow(next)
          // The reason just posted is shown at once: the list is refreshed,
          // but the panel already knows the text and the comment's URL.
          setBlockedReason(blockedReasonAfterWrite({ next, message, comment: data?.comment }))
          setArmedBlock(false)
          setReason('')
          setBlockNote({
            error: false,
            text: next
              ? 'Label `blocked` posé et raison postée en commentaire du ticket.'
              : 'Label `blocked` retiré.',
          })
          onSaved?.(data)
        } catch (error) {
          setBlockNote({ error: true, text: `Block failed: ${error?.message ?? error}` })
        } finally {
          setWritingBlock(false)
        }
      }

      // Choosing a value is the write: the select posts the canonical word and
      // waits for the tracker's answer. The local value moves only on success,
      // so a refused write leaves the old priority on screen.
      const writePriority = async (next) => {
        if (!next || next === priorityNow) return
        setWritingPriority(true)
        setPriorityNote(null)
        try {
          const response = await fetch(PRIORITY_URL, {
            method: 'POST',
            headers: { accept: 'application/json', 'content-type': 'application/json' },
            body: JSON.stringify({ key: mission.key, priority: next }),
          })
          const data = await response.json().catch(() => ({}))
          if (!response.ok) throw new Error(data?.error ?? `priority failed (${response.status})`)
          setPriorityNow(next)
          setPriorityNote({ error: false, text: `Priorité enregistrée dans le tracker : ${PRIORITY_LABELS[next] ?? next}.` })
          onPrioritySaved?.({ key: mission.key, priority: next })
        } catch (error) {
          setPriorityNote({ error: true, text: `Priority failed: ${error?.message ?? error}` })
        } finally {
          setWritingPriority(false)
        }
      }

      // Choosing a size is the write: the select posts the number and waits
      // for the tracker's answer. The local value moves only on success, so a
      // refused write leaves the old size on screen.
      const writePoints = async (next) => {
        const value = Number(next)
        if (!Number.isFinite(value) || value === pointsValue) return
        setWritingPoints(true)
        setPointsNote(null)
        try {
          const response = await fetch(POINTS_URL, {
            method: 'POST',
            headers: { accept: 'application/json', 'content-type': 'application/json' },
            body: JSON.stringify({ key: mission.key, points: value }),
          })
          const data = await response.json().catch(() => ({}))
          if (!response.ok) throw new Error(data?.error ?? `points failed (${response.status})`)
          setPointsValue(value)
          setPointsNote({ error: false, text: `Points enregistrés dans le tracker : ${data?.value ?? value}.` })
          onPointsSaved?.({ key: mission.key, points: value })
        } catch (error) {
          setPointsNote({ error: true, text: `Points failed: ${error?.message ?? error}` })
        } finally {
          setWritingPoints(false)
        }
      }

      // The pin is local: one POST writes `pins.yml`, and the panel's list
      // moves the mission to the top without a new tracker read.
      const writePin = async () => {
        if (writingPinRef.current) return
        writingPinRef.current = true
        const next = !pinnedNow
        track('mission.action', 'pin')
        track('mission.pin', next ? 'pin' : 'unpin')
        setWritingPin(true)
        setPinNote(null)
        try {
          const response = await fetch(PIN_URL, {
            method: 'POST',
            headers: { accept: 'application/json', 'content-type': 'application/json' },
            body: JSON.stringify({ key: mission.key, pinned: next }),
          })
          const data = await response.json().catch(() => ({}))
          if (!response.ok) throw new Error(data?.error ?? `pin failed (${response.status})`)
          setPinnedNow(next)
          setPinNote({ error: false, text: next ? 'Mission pinned at the top of the list.' : 'Mission unpinned.' })
          setPinStamp(pinStamp + 1)
          onPinSaved?.({ key: mission.key, pinned: next })
        } catch (error) {
          setPinNote({ error: true, text: `Pin failed: ${error?.message ?? error}` })
        } finally {
          writingPinRef.current = false
          setWritingPin(false)
        }
      }

      // The modal was the first click's answer; this is the confirmed one. The
      // success note names every worktree the host removed, with the branch.
      const closeLocalCheckout = async () => {
        setConfirmClose(false)
        track('mission.action', 'close-checkout')
        track('mission.close-checkout')
        setClosing(true)
        setCloseNote(null)
        try {
          const response = await fetch(LOCAL_CLOSE_URL, {
            method: 'POST',
            headers: { accept: 'application/json', 'content-type': 'application/json' },
            body: JSON.stringify({ key: mission.key, project: mission.project ?? null }),
          })
          const data = await response.json().catch(() => ({}))
          if (!response.ok) throw new Error(data?.error ?? `local close failed (${response.status})`)
          const removed = Array.isArray(data.worktreesRemoved) ? data.worktreesRemoved : []
          setCloseNote({
            error: false,
            text: `Local checkout closed: ${data.branch} deleted${removed.length > 0 ? `, worktrees removed: ${removed.join(', ')}` : ', no worktree to remove'}, clone on ${data.base} (${data.cloneSha}).`,
          })
        } catch (error) {
          setCloseNote({ error: true, text: `Local close refused: ${error?.message ?? error}` })
        } finally {
          setClosing(false)
        }
      }

      // The modal named the folder and its destination; this moves it. The host
      // re-reads the tracker before moving anything, and the row leaves the list
      // once it agrees.
      const archiveMission = async () => {
        setConfirmArchive(false)
        track('mission.action', 'archive')
        track('mission.archive')
        setArchiving(true)
        setArchiveNote(null)
        try {
          const response = await fetch(ARCHIVE_URL, {
            method: 'POST',
            headers: { accept: 'application/json', 'content-type': 'application/json' },
            body: JSON.stringify({ key: mission.key, project: mission.project ?? null }),
          })
          const data = await response.json().catch(() => ({}))
          if (!response.ok) throw new Error(data?.error ?? `archive failed (${response.status})`)
          setArchiving(false)
          setArchiveNote({ error: false, text: `Archived to ${data.archived}.` })
          onArchived?.({ key: mission.key, folder: data.folder ?? mission.folder })
        } catch (error) {
          setArchiving(false)
          setArchiveNote({ error: true, text: `Archive refused: ${error?.message ?? error}` })
        }
      }

      // One click, one report: the host reads the branch's diff and the declared
      // locales, writes the XLIFF when there is something to import, and answers
      // with the keys. Nothing here talks to Tolgee.
      const importTolgee = async () => {
        track('mission.tolgee')
        setImportingTolgee(true)
        setTolgeeNote(null)
        try {
          const response = await fetch(TOLGEE_URL, {
            method: 'POST',
            headers: { accept: 'application/json', 'content-type': 'application/json' },
            body: JSON.stringify({ key: mission.key, project: mission.project ?? null }),
          })
          const data = await response.json().catch(() => ({}))
          if (!response.ok) throw new Error(data?.error ?? `tolgee import failed (${response.status})`)
          const keys = Array.isArray(data.keys) ? data.keys : []
          const untranslated = Array.isArray(data.untranslated) ? data.untranslated : []
          setTolgeeKeys(keys)
          setTolgeeUntranslated(untranslated)
          const locales = [...new Set(keys.flatMap((entry) => entry.missing ?? []))]
          const reference = mission.translations?.reference ?? 'fr'
          setTolgeeNote({
            error: false,
            text: keys.length > 0
              ? `${keys.length} clé(s) manquante(s) en ${locales.join(', ')} — fichier écrit dans ${data.file}.`
              : untranslated.length > 0
                ? `${untranslated.length} clé(s) sans valeur ${reference} à écrire d’abord — aucun fichier écrit.`
                : 'Rien à importer : aucune clé du diff ne manque dans les locales déclarées.',
          })
        } catch (error) {
          setTolgeeNote({ error: true, text: `Import Tolgee : ${error?.message ?? error}` })
        } finally {
          setImportingTolgee(false)
        }
      }

      // Turning it on only opens the field; turning it off is the unblock.
      const toggleBlocked = (next) => {
        if (next) {
          setBlockNote(null)
          setArmedBlock(true)
          return
        }
        if (blockedNow) {
          writeBlocked(false)
          return
        }
        setArmedBlock(false)
        setReason('')
      }

      const savedBranch = mission.branch ?? ''
      const savedBase = mission.base ?? ''
      const dirty = branch.trim() !== savedBranch || base.trim() !== savedBase
      // A mission split into several PRs declares a list: the drawer shows it
      // and masks the single pair editor, so a save cannot flatten the stack.
      const declaredPairs = Array.isArray(mission.branches) && mission.branches.length > 1 ? mission.branches : null
      const checklistView = checklist?.exists ? parseChecklist(checklist.source) : null

      // The dependencies that hold the mission: a `Blocks` link whose target
      // has not reached the review. They are a cause of their own — no comment
      // to read, no label on the ticket — so the switch never counts them.
      const blockers = Array.isArray(mission.blockers) ? mission.blockers : []
      const heldByDependency = blockers.length > 0
      const markedBlocked = blockedNow || armedBlock || heldByDependency

      const detailsPanel = h(React.Fragment, null,
        h('dl', { className: 'missions-props' },
          h(DrawerRow, { label: 'State', value: STATE_LABELS[mission.state] ?? mission.state }),
          h(DrawerRow, { label: 'Type', value: TYPE_LABELS[mission.type] ?? mission.type }),
          // The priority is the one editable row: a native select, so the
          // keyboard and the platform menu work without a custom widget. The
          // four canonical words keep their order; a value outside the
          // vocabulary is kept and shown rather than silently dropped.
          h('dt', null, 'Priority'),
          h('dd', null,
            h('select', {
              className: 'missions-priority-select',
              'aria-label': 'Priority',
              value: priorityNow ?? '',
              disabled: writingPriority,
              onChange: (event) => {
                track('mission.priority', event.target.value)
                return writePriority(event.target.value)
              },
            },
              priorityNow === null
                ? h('option', { value: '', disabled: true, selected: true }, 'No priority')
                : null,
              (priorityNow !== null && !PRIORITY_ORDER.includes(priorityNow)
                ? [...PRIORITY_ORDER, priorityNow]
                : PRIORITY_ORDER
              ).map((choice) => h('option', {
                key: choice,
                value: choice,
                selected: choice === priorityNow,
              }, PRIORITY_LABELS[choice] ?? choice)),
            ),
          ),
          // The points row is editable for the same reason, on the panel's
          // scale: the current size is selected once, and a size the scale
          // does not offer (`4`, typed by hand) stays offered at the end.
          h('dt', null, 'Points'),
          h('dd', null,
            h('select', {
              className: 'missions-points-select',
              'aria-label': 'Points',
              value: pointsValue === null ? '' : String(pointsValue),
              disabled: writingPoints,
              onChange: (event) => {
                track('mission.points', event.target.value)
                return writePoints(event.target.value)
              },
            },
              pointsValue === null
                ? h('option', { value: '', disabled: true, selected: true }, 'No points')
                : null,
              (pointsValue !== null && !POINTS_SCALE.includes(pointsValue)
                ? [...POINTS_SCALE, pointsValue]
                : POINTS_SCALE
              ).map((choice) => h('option', {
                key: choice,
                value: String(choice),
                selected: choice === pointsValue,
              }, pointsText(choice))),
            ),
          ),
          // Two owners, two rows: the board that carries the issue follows the
          // key, so it is read and never chosen here; the repository that works
          // the mission is one choice, and writing it moves the prompt, the
          // worktree and the row.
          h(DrawerRow, { label: 'Project', value: mission.trackerName ?? mission.trackerId ?? null }),
          h(DrawerRow, {
            label: 'Repository',
            value: Array.isArray(mission.projectChoices) && mission.projectChoices.length > 0 ? undefined : (mission.projectName ?? mission.project),
          }, Array.isArray(mission.projectChoices) && mission.projectChoices.length > 0
            ? h('select', {
                className: 'missions-priority-select',
                'aria-label': 'Repository',
                value: projectNow,
                disabled: writingProject,
                onChange: (event) => writeProject(event.target.value),
              },
                h('option', { value: '' }, 'No repository'),
                mission.projectChoices.map((project) => h('option', {
                  key: project.id,
                  value: project.id,
                  selected: project.id === projectNow,
                }, project.name)),
              )
            : null),
          h(DrawerRow, { label: 'Epic', value: mission.epic }),
          h(DrawerRow, { label: 'Updated', value: relativeAge(mission.updatedAt) }),
        ),

        priorityNote
          ? h('p', {
              className: priorityNote.error ? 'missions-priority-note missions-priority-note--error' : 'missions-priority-note',
              role: priorityNote.error ? 'alert' : 'status',
            }, priorityNote.text)
          : null,

        projectNote
          ? h('p', {
              className: projectNote.error ? 'missions-priority-note missions-priority-note--error' : 'missions-priority-note',
              role: projectNote.error ? 'alert' : 'status',
            }, projectNote.text)
          : null,

        pointsNote
          ? h('p', {
              className: pointsNote.error ? 'missions-points-note missions-points-note--error' : 'missions-points-note',
              role: pointsNote.error ? 'alert' : 'status',
            }, pointsNote.text)
          : null,

        h('div', { className: 'missions-blocked', 'data-blocked': markedBlocked ? 'true' : 'false' },
          h('div', { className: 'missions-blocked-head' },
            h('span', { className: 'missions-blocked-title' },
              markedBlocked ? 'Mission bloquée' : 'Signaler un blocage',
            ),
            h(Switch, {
              label: 'Bloqué',
              checked: blockedNow || armedBlock,
              disabled: writingBlock,
              onChange: toggleBlocked,
            }),
          ),
          armedBlock && !blockedNow
            ? h('div', { className: 'missions-blocked-form' },
                h('label', { className: 'missions-blocked-field' },
                  h('span', { className: 'missions-blocked-label' }, 'Raison du blocage'),
                  h('textarea', {
                    className: 'missions-blocked-input',
                    rows: 3,
                    value: reason,
                    disabled: writingBlock,
                    placeholder: 'Ce qui empêche la mission d’avancer.',
                    onChange: (event) => setReason(event.target.value),
                  }),
                ),
                h('div', { className: 'missions-blocked-actions' },
                  h('button', {
                    type: 'button',
                    className: 'missions-blocked-apply',
                    disabled: writingBlock || !reason.trim(),
                    onClick: () => writeBlocked(true),
                  }, writingBlock ? 'Envoi…' : 'Bloquer'),
                  h('button', {
                    type: 'button',
                    className: 'missions-blocked-cancel',
                    disabled: writingBlock,
                    onClick: () => { setArmedBlock(false); setReason(''); setBlockNote(null) },
                  }, 'Annuler'),
                ),
              )
            : blockedNow
              ? h(BlockedReason, { reason: blockedReason })
              : null,
          heldByDependency ? h(BlockedBy, { blockers }) : null,
          !blockedNow && !armedBlock && !heldByDependency
            ? h('p', { className: 'missions-blocked-hint' },
                'Le label `blocked` et sa raison partent dans le tracker ; rien n’est gardé ici.',
              )
            : null,
          blockNote
            ? h('p', { className: blockNote.error ? 'missions-blocked-note missions-blocked-note--error' : 'missions-blocked-note', role: blockNote.error ? 'alert' : 'status' }, blockNote.text)
            : null,
        ),

        h('div', { className: 'missions-declare' },
          declaredPairs
            ? h('div', { className: 'missions-pairs' },
                h('span', { className: 'missions-declare-label' }, 'Branches'),
                h('ul', { className: 'missions-pairs-list' },
                  declaredPairs.map((pair, index) => h('li', { key: pair.branch, className: 'missions-pairs-item' },
                    h('code', { className: 'missions-pairs-branch' }, pair.branch),
                    h('span', { className: 'missions-pairs-base' }, ` sur ${pair.base}`),
                    index === 0 ? h('span', { className: 'missions-pairs-first' }, ' base de mission') : null,
                  )),
                ),
                h('p', { className: 'missions-declare-note' },
                  'Mission découpée en plusieurs PR : la liste se lit ici et s’écrit par la session de découpe.',
                ),
              )
            : null,
          declaredPairs
            ? null
            : h('label', { className: 'missions-declare-field' },
            h('span', { className: 'missions-declare-label' }, 'Branch'),
            h('input', {
              type: 'text',
              className: 'missions-declare-input',
              value: branch,
              placeholder: 'gh-49',
              spellCheck: false,
              autoComplete: 'off',
              disabled: saving,
              onChange: (event) => setBranch(event.target.value),
            }),
          ),
          declaredPairs
            ? null
            : h('label', { className: 'missions-declare-field' },
            h('span', { className: 'missions-declare-label' }, 'Base'),
            h('input', {
              type: 'text',
              className: 'missions-declare-input',
              value: base,
              placeholder: 'main',
              spellCheck: false,
              autoComplete: 'off',
              disabled: saving,
              onChange: (event) => setBase(event.target.value),
            }),
          ),
          declaredPairs
            ? null
            : h('button', {
              type: 'button',
              className: 'missions-declare-save',
              onClick: saveDeclaration,
              disabled: saving || !dirty,
            }, saving ? 'Saving…' : 'Save branch'),
          declareNote
            ? h('p', { className: declareNote.error ? 'missions-declare-note missions-declare-note--error' : 'missions-declare-note', role: declareNote.error ? 'alert' : 'status' }, declareNote.text)
            : null,
        ),

        tolgeeNote !== null
          ? h('p', { className: tolgeeNote.error ? 'missions-tolgee-note missions-tolgee-note--error' : 'missions-tolgee-note', role: tolgeeNote.error ? 'alert' : 'status' }, tolgeeNote.text)
          : null,

        tolgeeNote !== null && (tolgeeKeys?.length > 0 || tolgeeUntranslated.length > 0)
          ? h('div', { className: 'missions-tolgee' },
              tolgeeKeys !== null && tolgeeKeys.length > 0
                ? h('div', { className: 'missions-tolgee-block' },
                    h('p', { className: 'missions-tolgee-title' }, 'Clés de traduction du diff'),
                    h('ul', { className: 'missions-tolgee-list' },
                      tolgeeKeys.map((entry) => h('li', { key: entry.key, className: 'missions-tolgee-key' },
                        h('code', null, entry.key),
                        h('span', { className: 'missions-tolgee-missing' }, `manque en ${entry.missing.join(', ')}`),
                      )),
                    ),
                  )
                : null,
              tolgeeUntranslated.length > 0
                ? h('div', { className: 'missions-tolgee-block' },
                    h('p', { className: 'missions-tolgee-title' }, 'À écrire en fr d’abord'),
                    h('ul', { className: 'missions-tolgee-list' },
                      tolgeeUntranslated.map((entry) => h('li', { key: entry.key, className: 'missions-tolgee-key' },
                        h('code', null, entry.key),
                        h('span', { className: 'missions-tolgee-missing' }, (entry.occurrences ?? []).join(', ')),
                      )),
                    ),
                  )
                : null,
            )
          : null,
      )

      const journalPanel = h('section', { className: 'missions-journal', 'aria-label': 'Mission journal' },
        journal?.exists && journal.folder
          ? h('div', { className: 'missions-journal-head' },
              h('span', { className: 'missions-journal-meta' }, `missions/${journal.folder}/journal.md · ${relativeAge(journal.mtimeMs)}`),
            )
          : null,
        journal === null
          ? h('p', { className: 'missions-journal-hint' }, 'Loading the journal…')
          : journal.error
            ? h('p', { className: 'missions-journal-hint' }, 'Journal unavailable: the host did not answer.')
            : journal.exists
              ? h('pre', { className: 'missions-journal-text', tabIndex: 0 }, journal.source)
              : h('p', { className: 'missions-journal-hint' }, journal.folder
                  ? 'No journal yet — it is written at cadrage.'
                  : 'No mission folder yet — declare a branch to create it.'),
      )

      const checklistPanel = h('section', { className: 'missions-checklist', 'aria-label': 'Mission checklist' },
        checklist?.exists && checklistView
          ? h('div', { className: 'missions-checklist-head' },
              h('span', { className: 'missions-checklist-meta' }, checklistView.counts.total > 0
                  ? `${checklistView.counts.checked}/${checklistView.counts.total} · ${relativeAge(checklist.mtimeMs)}`
                  : relativeAge(checklist.mtimeMs)),
            )
          : null,
        checklist === null
          ? h('p', { className: 'missions-checklist-hint' }, 'Loading the checklist…')
          : checklist.error
            ? h('p', { className: 'missions-checklist-hint' }, 'Checklist unavailable: the host did not answer.')
            : checklist.exists
              ? checklistView.blocks.length > 0
                ? h(ChecklistBlocks, { blocks: checklistView.blocks })
                : h('p', { className: 'missions-checklist-hint' }, 'Empty checklist — it is filled at cadrage.')
              : h('p', { className: 'missions-checklist-hint' }, checklist.folder
                  ? 'No checklist yet — it is written at cadrage.'
                  : 'No mission folder yet — declare a branch to create it.'),
      )

      const panelContent = section === 'journal' ? journalPanel : section === 'checklist' ? checklistPanel : detailsPanel

      // A done mission plays no session: the note under the foot says so in one
      // clause and names the gesture that is left, the archive. The blocker
      // sentence alone read like a refusal of the archive click (MIS-174).
      const doneNote = mission.state === 'done'
        ? 'This mission is done: no session. Archive moves the folder to missions/archives.'
        : null

      const drawerTabs = h('div', { className: 'missions-drawer-tabs', role: 'tablist', 'aria-label': 'Mission sections' },
        DRAWER_TABS.map((entry) => h('button', {
          key: entry.id,
          type: 'button',
          role: 'tab',
          className: 'missions-drawer-tab',
          id: `missions-drawer-tab-${entry.id}`,
          'aria-selected': section === entry.id ? 'true' : 'false',
          'aria-controls': section === entry.id ? 'missions-drawer-panel' : undefined,
          onClick: () => { track(`mission.tab.${entry.id}`); setSection(entry.id) },
        }, entry.label)),
      )

      // Journal and checklist fill the drawer: the body scrolls on its own and
      // the drawer stops scrolling. Details keeps the drawer's own scroll.
      const filling = section !== 'details'

      return h('aside', {
        className: filling ? 'missions-drawer missions-drawer--fill' : 'missions-drawer',
        role: 'complementary',
        'aria-label': `Mission ${mission.key}`,
      },
          h('div', { className: 'missions-drawer-head' },
            theme === 'manga'
              ? h('div', { className: 'missions-drawer-portrait' }, h('img', { src: ART.avatar, alt: '' }))
              : null,
            h('div', null,
              h('div', { className: 'missions-drawer-key' }, mission.key),
              h('h2', { className: 'missions-drawer-title' }, mission.title),
            ),
            // On the dashboard the drawer is the mission's fiche, not its full
            // page: the door to the Missions tab stays one named gesture away.
            onOpenFullMission
              ? h('button', { type: 'button', className: 'missions-drawer-goto', onClick: onOpenFullMission }, 'Open full mission')
              : null,
            h('button', { type: 'button', className: 'missions-drawer-close', onClick: onClose, 'aria-label': 'Close', 'data-tip': 'Close' },
              h('svg', { width: 13, height: 13, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.6 },
                h('path', { d: 'M4 4l8 8M12 4l-8 8', 'stroke-linecap': 'round' }),
              ),
            ),
          ),

          drawerTabs,

          h('div', {
            className: 'missions-drawer-panel',
            role: 'tabpanel',
            id: 'missions-drawer-panel',
            'aria-labelledby': `missions-drawer-tab-${section}`,
          }, panelContent),

          note ? h('p', { className: 'missions-drawer-note' }, note) : null,
          closeNote ? h('p', { className: closeNote.error ? 'missions-drawer-note missions-drawer-note--error' : 'missions-drawer-note' }, closeNote.text) : null,
          archiveNote ? h('p', { className: archiveNote.error ? 'missions-drawer-note missions-drawer-note--error' : 'missions-drawer-note' }, archiveNote.text) : null,
          pinNote ? h('p', { className: pinNote.error ? 'missions-drawer-note missions-drawer-note--error' : 'missions-drawer-note' }, pinNote.text) : null,
          doneNote
            ? h('p', { id: 'missions-session-blocked', className: 'missions-drawer-note' }, doneNote)
            : blocker ? h('p', { id: 'missions-session-blocked', className: 'missions-drawer-note missions-drawer-note--blocked' }, `Session blocked: ${blocker}.`) : null,

          // The dialogs of the two destructive gestures: the panel's own, so
          // the folder, the branch and the worktrees are named before anything
          // moves, and no browser prompt is involved.
          confirmArchive
            ? h(ConfirmDialog, {
                title: 'Archive the mission',
                confirmLabel: 'Confirm archive',
                busy: archiving,
                onCancel: () => setConfirmArchive(false),
                onConfirm: archiveMission,
              },
                h('p', null, `This moves missions/${folderName ?? mission.key}/ to missions/archives/${folderName ?? mission.key}/. Nothing is deleted; the ticket is untouched.`),
              )
            : null,
          confirmClose
            ? h(ConfirmDialog, {
                title: 'Close the local checkout',
                confirmLabel: 'Close the checkout',
                danger: true,
                busy: closing,
                confirmDisabled: closeWorktrees === null && closeScanError === null,
                onCancel: () => setConfirmClose(false),
                onConfirm: closeLocalCheckout,
              },
                h('p', null, `This deletes the local branch ${closeBranchText} and removes its linked checkouts in ${mission.projectName ?? mission.project ?? 'its repository'}. The clone returns to its base; the remote and the ticket are untouched.`),
                closeScanError !== null
                  ? h('p', { className: 'missions-queue-note missions-queue-note--error', role: 'alert' }, `The worktree scan failed: ${closeScanError}. The host still removes every checkout of these branches.`)
                  : closeWorktrees === null
                  ? h('p', null, 'Reading the worktrees…')
                  : closeWorktrees.length > 0
                    ? h('ul', { className: 'missions-confirm-list' },
                        closeWorktrees.map((worktree) => h('li', { key: worktree.path ?? worktree.name },
                          h('code', null, worktree.name), ` — ${worktree.branch} (${worktree.path})`,
                        )),
                      )
                    : h('p', null, `No linked checkout is listed; the host still removes every worktree of ${closeBranchText}.`),
              )
            : null,

          h('div', { className: 'missions-drawer-foot' },
            // A named bar, not a row of icons: the secondary texts first, then
            // the pin, the More menu of rare gestures, and the primary last.
            h('div', { className: 'missions-drawer-actions', role: 'toolbar', 'aria-label': 'Mission actions' },
              mission.state === 'in-review'
                ? h('button', {
                    type: 'button',
                    className: 'missions-action',
                    onClick: startFeedbackSession,
                    disabled: blocker !== null,
                    title: blocker ?? feedbackLabel,
                    'aria-label': feedbackLabel,
                    'aria-describedby': blocker ? 'missions-session-blocked' : undefined,
                  }, feedbackLabel)
                : null,
              // The blind review reads the same remarks without the diff: it
              // follows the feedback, as in the study, and is closed by the
              // same lock so the two readings cannot diverge.
              mission.state === 'in-review'
                ? h('button', {
                    type: 'button',
                    className: 'missions-action',
                    onClick: startBlindReviewSession,
                    disabled: blocker !== null,
                    title: blocker ?? blindLabel,
                    'aria-label': blindLabel,
                    'aria-describedby': blocker ? 'missions-session-blocked' : undefined,
                  }, blindLabel)
                : null,
              // A pin is this checkout's reading order, not the tracker's: the
              // button is offered in every state, named, and says where it
              // stands.
              h('button', {
                type: 'button',
                className: pinnedNow
                  ? 'missions-action missions-action--pin missions-action--pinned'
                  : 'missions-action missions-action--pin',
                onClick: writePin,
                disabled: writingPin,
                'aria-pressed': pinnedNow ? 'true' : 'false',
                title: writingPin ? 'Saving the pin…' : pinnedNow ? 'Unpin' : 'Pin',
                'aria-label': writingPin ? 'Saving the pin…' : pinnedNow ? 'Unpin' : 'Pin',
              },
                h('span', {
                  // The drawing is re-keyed on every successful write: React
                  // remounts it, which replays the stamp — never on opening,
                  // where no row has been stamped yet.
                  key: `${pinnedNow ? 'pin-up' : 'pin-down'}-${pinStamp}`,
                  className: pinStamp > 0
                    ? 'missions-pin-icon missions-pin-icon--stamped'
                    : 'missions-pin-icon',
                }, h(ActionIcon, { name: 'pin', pinned: pinnedNow })),
                pinnedNow ? 'Unpin' : 'Pin',
              ),
              // The rare gestures live in one named menu, each item with its
              // description. The menu is a disclosure, not a second toolbar.
              moreItems.length > 0
                ? h('div', { className: 'missions-more' },
                    h('button', {
                      type: 'button',
                      className: 'missions-action',
                      onClick: () => setMoreOpen(!moreOpen),
                      'aria-haspopup': 'menu',
                      'aria-expanded': moreOpen ? 'true' : 'false',
                    }, 'More'),
                    moreOpen
                      ? h('div', { className: 'missions-menu', role: 'menu', 'aria-label': 'More mission actions' },
                          moreItems.map((item) => item.href
                            ? h('a', {
                                key: item.id,
                                className: 'missions-menu-item',
                                role: 'menuitem',
                                href: item.href,
                                target: '_blank',
                                rel: 'noreferrer noopener',
                                onClick: () => {
                                  track('mission.action.more', item.id)
                                  track('mission.open-tracker')
                                  setMoreOpen(false)
                                },
                              },
                                h('span', { className: 'missions-menu-label' }, item.label),
                                h('span', { className: 'missions-menu-desc' }, item.description),
                              )
                            : h('button', {
                                key: item.id,
                                type: 'button',
                                role: 'menuitem',
                                className: item.danger ? 'missions-menu-item missions-menu-item--danger' : 'missions-menu-item',
                                disabled: item.disabled === true,
                                onClick: () => {
                                  track('mission.action.more', item.id)
                                  setMoreOpen(false)
                                  return item.run()
                                },
                              },
                                h('span', { className: 'missions-menu-label' }, item.label),
                                h('span', { className: 'missions-menu-desc' }, item.description),
                              )),
                        )
                      : null,
                  )
                : null,
              // The primary closes the bar: the step session, the review's
              // validation, the archive. A text button in every state.
              mission.state === 'done'
                ? h('button', {
                    type: 'button',
                    className: 'missions-action missions-action--primary',
                    onClick: () => setConfirmArchive(true),
                    disabled: archiving,
                  }, archiving ? 'Archiving…' : 'Archive')
                : h('button', {
                    type: 'button',
                    className: 'missions-action missions-action--primary',
                    onClick: () => runPrimary(),
                    disabled: blocker !== null,
                    title: blocker ?? (mission.state === 'in-review' ? validateLabel : sessionLabel),
                    'aria-label': mission.state === 'in-review' ? validateLabel : sessionLabel,
                    'aria-describedby': blocker ? 'missions-session-blocked' : undefined,
                  }, mission.state === 'in-review' ? validateLabel : sessionLabel),
            ),
          ),
        )
    }

    const CREATE_TYPE_LABELS = { bug: 'Bug', story: 'Story' }
    const CREATE_PRIORITY_LABELS = { urgent: 'Urgent', high: 'High', normal: 'Normal', low: 'Low' }

    /**
     * The creation drawer: one form over the options the host declares, a
     * canonical payload, and the created key back to the panel.
     *
     * Two choices, two owners: the project is the board that receives the
     * issue and carries its vocabulary, the repository is the checkout that
     * will work it. The epics are read for the chosen board alone, and the two
     * read-only lines say what the host will write: the initial status, and the
     * current account.
     */
    function MissionCreateDrawer({ onClose, onCreated }) {
      const [options, setOptions] = React.useState(null)
      const [optionsError, setOptionsError] = React.useState(null)
      const [trackerId, setTrackerId] = React.useState('')
      const [projectId, setProjectId] = React.useState('')
      const [title, setTitle] = React.useState('')
      const [description, setDescription] = React.useState('')
      const [type, setType] = React.useState('')
      const [priority, setPriority] = React.useState('')
      const [epic, setEpic] = React.useState('')
      const [epics, setEpics] = React.useState([])
      const [epicsLoading, setEpicsLoading] = React.useState(false)
      const [epicsError, setEpicsError] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState(null)
      // A 201 whose field does not say the whole truth (the issue exists, the
      // folder does not): the form freezes and says it, so nobody replays it.
      const [created, setCreated] = React.useState(null)
      // One POST per click, even before React has rendered the disabled button.
      const busyRef = React.useRef(false)
      const tracker = (options?.trackers ?? []).find((entry) => entry.id === trackerId) ?? null

      React.useEffect(() => {
        let alive = true
        fetch(CREATE_URL, { headers: { accept: 'application/json' } })
          .then((response) => response.json().then((data) => ({ ok: response.ok, data })))
          .then(({ ok, data }) => {
            if (!alive) return
            if (!ok || data?.error) throw new Error(data?.error ?? 'options unavailable')
            const trackers = Array.isArray(data?.trackers) ? data.trackers : []
            const repositories = Array.isArray(data?.repositories) ? data.repositories : []
            setOptions({ ...data, trackers, repositories })
            const first = trackers[0] ?? null
            if (first) {
              setTrackerId(first.id)
              setType(first.types?.[0] ?? '')
              setPriority(data.defaultPriority ?? first.priorities?.[0] ?? '')
            }
            setProjectId(repositories[0]?.id ?? '')
          })
          .catch((failure) => {
            if (alive) setOptionsError(failure?.message ?? 'options unavailable')
          })
        return () => {
          alive = false
        }
      }, [])

      // The epics belong to the chosen board: another tracker is never called,
      // and a late answer for a board already left is dropped.
      React.useEffect(() => {
        if (!trackerId) return undefined
        let alive = true
        setEpicsLoading(true)
        setEpicsError(null)
        setEpics([])
        fetch(`${CREATE_EPICS_URL}?tracker=${encodeURIComponent(trackerId)}`, { headers: { accept: 'application/json' } })
          .then((response) => response.json().then((data) => ({ ok: response.ok, data })))
          .then(({ ok, data }) => {
            if (!alive) return
            if (!ok || data?.error) throw new Error(data?.error ?? 'epics unavailable')
            setEpics(Array.isArray(data?.epics) ? data.epics : [])
          })
          .catch((failure) => {
            if (alive) setEpicsError(failure?.message ?? 'epics unavailable')
          })
          .finally(() => {
            if (alive) setEpicsLoading(false)
          })
        return () => {
          alive = false
        }
      }, [trackerId])

      React.useEffect(() => {
        const onKey = (event) => {
          if (event.key === 'Escape' && !busyRef.current) onClose()
        }
        document.addEventListener('keydown', onKey)
        return () => document.removeEventListener('keydown', onKey)
      }, [onClose])

      // Changing the board changes the vocabulary: the type and priority that
      // board cannot write are replaced, and the epics start over.
      const chooseTracker = (nextId) => {
        const next = (options?.trackers ?? []).find((entry) => entry.id === nextId) ?? null
        const nextTypes = next?.types ?? []
        const nextPriorities = next?.priorities ?? []
        const wantedPriority = options?.defaultPriority ?? priority
        setTrackerId(nextId)
        setType(nextTypes.includes(type) ? type : (nextTypes[0] ?? ''))
        setPriority(nextPriorities.includes(priority) ? priority : (nextPriorities.includes(wantedPriority) ? wantedPriority : (nextPriorities[0] ?? '')))
        setEpic('')
        setEpics([])
        setEpicsError(null)
      }

      const submit = (event) => {
        event.preventDefault()
        if (busyRef.current) return
        if (!trackerId) {
          setError('Choose a project.')
          return
        }
        if (!projectId) {
          setError('Choose a repository.')
          return
        }
        if (!title.trim()) {
          setError('A title is required.')
          return
        }
        if (description.trim().length > 4000) {
          setError('The description is 4000 characters at most.')
          return
        }
        setError(null)
        busyRef.current = true
        setBusy(true)
        fetch(CREATE_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({
            tracker: trackerId,
            project: projectId,
            title: title.trim(),
            description: description.trim(),
            type,
            priority,
            epic: epic === '' ? null : epic,
          }),
        })
          .then((response) => response.json().then((data) => ({ ok: response.ok, data })))
          .then(({ ok, data }) => {
            if (!ok || data?.error) throw new Error(data?.error ?? 'create failed')
            if (data?.warning) {
              setCreated({ key: data?.key ?? null, warning: data.warning })
              busyRef.current = false
              setBusy(false)
              return
            }
            onCreated(data)
          })
          .catch((failure) => {
            // The form keeps what was typed: a refused creation is retried,
            // not retyped.
            setError(failure?.message ?? 'create failed')
            busyRef.current = false
            setBusy(false)
          })
      }

      const trackers = options?.trackers ?? []
      const repositories = options?.repositories ?? []
      const trackerTypes = tracker?.types ?? []
      const trackerPriorities = tracker?.priorities ?? []
      const loading = options === null && optionsError === null
      const fieldsDisabled = busy || options === null || created !== null

      return h('aside', {
        className: 'missions-drawer missions-drawer--fill',
        role: 'complementary',
        'aria-label': 'Create a mission',
      },
        h('div', { className: 'missions-drawer-head' },
          h('div', null,
            h('div', { className: 'missions-drawer-key' }, 'New mission'),
            h('h2', { className: 'missions-drawer-title' }, 'Create a mission'),
          ),
          h('button', { type: 'button', className: 'missions-drawer-close', onClick: onClose, 'aria-label': 'Close', 'data-tip': 'Close', disabled: busy }, '×'),
        ),

        optionsError
          ? h('p', { className: 'missions-drawer-note missions-drawer-note--error', role: 'alert' }, `The creation options failed: ${optionsError}`)
          : null,

        h('form', { className: 'wf-form', onSubmit: submit },
          h('label', { className: 'wf-field' },
            h('span', null, 'Project'),
            h('select', {
              value: trackerId,
              onChange: (event) => chooseTracker(event.target.value),
              disabled: fieldsDisabled,
              'aria-label': 'Project',
            },
              trackers.length === 0
                ? h('option', { value: '' }, loading ? 'Loading…' : 'No project')
                : trackers.map((entry) => h('option', { key: entry.id, value: entry.id }, entry.name)),
            ),
          ),

          h('label', { className: 'wf-field' },
            h('span', null, 'Repository'),
            h('select', {
              value: projectId,
              onChange: (event) => setProjectId(event.target.value),
              disabled: fieldsDisabled,
              'aria-label': 'Repository',
            },
              repositories.length === 0
                ? h('option', { value: '' }, loading ? 'Loading…' : 'No repository')
                : repositories.map((entry) => h('option', { key: entry.id, value: entry.id }, entry.name)),
            ),
          ),

          h('label', { className: 'wf-field' },
            h('span', null, 'Title'),
            h('input', {
              type: 'text',
              value: title,
              maxLength: 255,
              onChange: (event) => setTitle(event.target.value),
              disabled: fieldsDisabled,
              autoFocus: true,
              'aria-label': 'Title',
            }),
          ),

          h('label', { className: 'wf-field' },
            h('span', null, 'Description'),
            h('textarea', {
              value: description,
              maxLength: 4000,
              rows: 3,
              onChange: (event) => setDescription(event.target.value),
              disabled: fieldsDisabled,
              'aria-label': 'Description',
            }),
          ),

          h('div', { className: 'missions-create-pair' },
            h('label', { className: 'wf-field' },
              h('span', null, 'Type'),
              h('select', {
                value: type,
                onChange: (event) => setType(event.target.value),
                disabled: fieldsDisabled || trackerTypes.length === 0,
                'aria-label': 'Type',
              },
                trackerTypes.map((entry) => h('option', { key: entry, value: entry }, CREATE_TYPE_LABELS[entry] ?? entry)),
              ),
            ),
            h('label', { className: 'wf-field' },
              h('span', null, 'Priority'),
              h('select', {
                value: priority,
                onChange: (event) => setPriority(event.target.value),
                disabled: fieldsDisabled || trackerPriorities.length === 0,
                'aria-label': 'Priority',
              },
                trackerPriorities.map((entry) => h('option', { key: entry, value: entry }, CREATE_PRIORITY_LABELS[entry] ?? entry)),
              ),
            ),
          ),

          h('label', { className: 'wf-field' },
            h('span', null, 'Epic'),
            h('select', {
              value: epic,
              onChange: (event) => setEpic(event.target.value),
              disabled: fieldsDisabled || epicsLoading,
              'aria-label': 'Epic',
            },
              h('option', { value: '' }, epicsLoading ? 'Loading epics…' : 'No epic'),
              epics.map((entry) => h('option', { key: entry.id, value: entry.id }, entry.label)),
            ),
          ),
          epicsError ? h('p', { className: 'wf-error', role: 'alert' }, `The epics failed: ${epicsError}`) : null,

          h('dl', { className: 'missions-props' },
            h('dt', null, 'Status'),
            h('dd', null, options?.status ?? 'to-refine'),
            h('dt', null, 'Assigned to me'),
            h('dd', null, 'You'),
          ),

          loading ? h('p', { className: 'missions-drawer-note' }, 'Loading the options…') : null,
          error ? h('p', { className: 'wf-error', role: 'alert' }, error) : null,
          created ? h('p', { className: 'missions-drawer-note', role: 'status' }, created.warning) : null,

          h('div', { className: 'wf-form-actions' },
            created
              ? h('button', { type: 'button', className: 'missions-btn wf-primary', onClick: () => onCreated(created) }, 'Close')
              : h('button', { type: 'button', className: 'missions-btn', onClick: onClose, disabled: busy }, 'Cancel'),
            created
              ? null
              : h('button', {
                  type: 'submit',
                  className: 'missions-btn wf-primary',
                  disabled: busy || options === null || !trackerId || !projectId || !title.trim(),
                }, busy ? 'Creating…' : 'Create'),
          ),
        ),
      )
    }

    /** Theme-specific loading indicator, shared by every view. */
    function PanelLoader({ theme }) {
      const manga = theme === 'manga'
      return h('div', { className: 'missions-loader', role: 'status', 'aria-live': 'polite' },
        manga
          ? h('div', { className: 'missions-sharingan', 'aria-hidden': 'true' },
              h('svg', { viewBox: '0 0 120 120', xmlns: 'http://www.w3.org/2000/svg' },
                h('circle', { cx: 60, cy: 60, r: 56, fill: '#f4ead8', stroke: '#1f1f1f', strokeWidth: 3 }),
                h('circle', { cx: 60, cy: 60, r: 46, fill: '#c9352a', stroke: '#1f1f1f', strokeWidth: 3 }),
                h('circle', { cx: 60, cy: 60, r: 13, fill: '#1f1f1f' }),
                h('g', { className: 'missions-sharingan-tomoe' },
                  h('path', { d: 'M60 24 q11 8 4 19 q-10 1 -10 -8 q0 -7 6 -11 Z', fill: '#1f1f1f' }),
                  h('path', { d: 'M60 24 q11 8 4 19 q-10 1 -10 -8 q0 -7 6 -11 Z', fill: '#1f1f1f', transform: 'rotate(120 60 60)' }),
                  h('path', { d: 'M60 24 q11 8 4 19 q-10 1 -10 -8 q0 -7 6 -11 Z', fill: '#1f1f1f', transform: 'rotate(240 60 60)' }),
                ),
                h('circle', { cx: 45, cy: 38, r: 6, fill: '#ffffff', opacity: 0.4 }),
              ),
            )
          : h('span', { className: 'missions-spinner', 'aria-hidden': 'true' }),
        h('span', { className: 'missions-loader-label' }, 'Loading…'),
      )
    }

    /**
     * The refresh command's drawing, chosen the way `PanelLoader` chooses its
     * indicator: the theme picks the icon, the button keeps one contract. The
     * shuriken turns; the circular arrow holds still, so the icon never reads as
     * a second spinner.
     */
    function RefreshIcon({ theme }) {
      if (theme === 'manga') {
        return h('svg', { viewBox: '0 0 24 24', width: 15, height: 15, 'aria-hidden': 'true', className: 'missions-icon-shuriken' },
          h('path', { d: 'M12 1.6 14.8 9.2 22.4 12 14.8 14.8 12 22.4 9.2 14.8 1.6 12 9.2 9.2 Z', fill: 'currentColor' }),
          h('circle', { cx: 12, cy: 12, r: 2.2, fill: 'var(--skin-page-2)', stroke: 'currentColor', strokeWidth: 1.2 }),
        )
      }
      return h('svg', { viewBox: '0 0 24 24', width: 15, height: 15, 'aria-hidden': 'true', className: 'missions-icon-arrow', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round' },
        h('path', { d: 'M20.4 11.2a8.4 8.4 0 1 1-2.5-6.1' }),
        h('path', { d: 'M20.6 3.8v7.2h-7.2' }),
      )
    }

    /**
     * The creation drawing, chosen like `RefreshIcon` chooses its own: the
     * manga theme stamps a torn-paper seal around a brush plus, in the skin's
     * own paper, ink and accent; the default theme keeps the bare plus. The
     * seal stamps twice, so it never reads as a second spinner.
     */
    function PlusIcon({ theme }) {
      if (theme === 'manga') {
        return h('svg', { viewBox: '0 0 24 24', width: 15, height: 15, 'aria-hidden': 'true', className: 'missions-icon-seal' },
          h('path', { d: 'M4.6 4.4 L6.9 3.95 L9.2 4.45 L11.6 4 L14 4.35 L16.5 3.9 L18.4 4.3 L19.35 4.15 L19.6 6.3 L19.25 8.6 L19.65 11 L19.3 13.4 L19.6 15.8 L19.5 18 L19.45 19.4 L17.2 19.7 L14.9 19.35 L12.6 19.75 L10.3 19.4 L8 19.75 L5.7 19.5 L4.5 19.55 L4.15 17.3 L4.55 15 L4.2 12.6 L4.5 10.2 L4.25 6.9 Z', fill: 'var(--skin-page-3)', stroke: 'currentColor', strokeWidth: 1.4, strokeLinejoin: 'round' }),
          h('path', { d: 'M19 3.1 L19.65 3.12 L20.04 3.65 L20.35 4.25 L19.95 4.8 L19.64 5.36 L19 5.43 L18.34 5.39 L18.03 4.81 L17.74 4.25 L17.96 3.65 L18.35 3.12 Z', fill: 'var(--skin-accent-strong)' }),
          h('path', { d: 'M10.8 5.8 L13.2 5.8 L13.35 9.9 L13.35 14.1 L13.2 18.2 L10.8 18.2 L10.65 14.1 L10.65 9.9 Z', fill: 'currentColor' }),
          h('path', { d: 'M5.8 10.8 L5.8 13.2 L9.9 13.35 L14.1 13.35 L18.2 13.2 L18.2 10.8 L14.1 10.65 L9.9 10.65 Z', fill: 'currentColor' }),
        )
      }
      return h('svg', { viewBox: '0 0 24 24', width: 15, height: 15, 'aria-hidden': 'true', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round' },
        h('path', { d: 'M12 5v14' }),
        h('path', { d: 'M5 12h14' }),
      )
    }

    /**
     * The switch back to the principal: an arrow that leaves the linked
     * checkout towards the line it came from. Drawn at 13 px, decorative —
     * the button's `title` and `aria-label` carry the name.
     */
    function MainWorktreeIcon() {
      return h('svg', { viewBox: '0 0 16 16', width: 13, height: 13, fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
        h('path', { d: 'M13.2 3.4v9.2' }),
        h('path', { d: 'M10.2 8H3.2' }),
        h('path', { d: 'M5.9 5.1 3 8l2.9 2.9' }),
      )
    }


    /**
     * The foot's gesture drawings. No icon library ships here: each one is
     * drawn in place at 15 px, in the action's own colour, and the button's
     * `title` and `aria-label` carry the name — the drawing stays decorative.
     */
    function ActionIcon({ name, pinned = false }) {
      const common = {
        viewBox: '0 0 16 16', width: 15, height: 15, fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true',
      }
      if (name === 'tracker') {
        // An external link: a frame the arrow leaves.
        return h('svg', common,
          h('path', { d: 'M6.5 3H3.5A1.5 1.5 0 0 0 2 4.5v8A1.5 1.5 0 0 0 3.5 14h8a1.5 1.5 0 0 0 1.5-1.5V9.5' }),
          h('path', { d: 'M9.5 2.5h4v4M13.5 2.5 7.5 8.5' }),
        )
      }
      if (name === 'feedback') {
        // A speech bubble: the PR's remarks.
        return h('svg', common,
          h('path', { d: 'M13.4 9.4A1.6 1.6 0 0 1 11.8 11H5.2L2.6 13.3V3.6A1.6 1.6 0 0 1 4.2 2h7.6a1.6 1.6 0 0 1 1.6 1.6Z' }),
        )
      }
      if (name === 'validate') {
        // A seal: the colleagues' validation, recorded in the ticket.
        return h('svg', common,
          h('circle', { cx: 8, cy: 8, r: 6 }),
          h('path', { d: 'M5.3 8.2 7.2 10.1 10.8 6.1' }),
        )
      }
      if (name === 'audit') {
        // A magnifier: the validation session rereads the ticket against the
        // repository, and reports what it finds.
        return h('svg', common,
          h('circle', { cx: 7.1, cy: 7.1, r: 4.1 }),
          h('path', { d: 'M10.2 10.2 13.6 13.6' }),
        )
      }
      if (name === 'close') {
        // A circled cross: the gesture deletes the local checkout.
        return h('svg', common,
          h('circle', { cx: 8, cy: 8, r: 6 }),
          h('path', { d: 'M6.1 6.1l3.8 3.8M9.9 6.1l-3.8 3.8' }),
        )
      }
      if (name === 'confirm') {
        // A check: the second click confirms the gesture.
        return h('svg', common, h('path', { d: 'M3.4 8.7 6.3 11.6 12.6 5' }))
      }
      if (name === 'archive') {
        // A box with its lid: the mission folder moves to missions/archives/.
        return h('svg', common,
          h('path', { d: 'M2.2 5.6h11.6v7.2a1 1 0 0 1-1 1H3.2a1 1 0 0 1-1-1Z' }),
          h('path', { d: 'M1.8 3.4h12.4v2.2H1.8z' }),
          h('path', { d: 'M6.4 8.6h3.2' }),
        )
      }
      if (name === 'tolgee') {
        // A page with an arrow leaving it: the mission's keys go to Tolgee as
        // a file, and nothing is read back.
        return h('svg', common,
          h('path', { d: 'M3.5 2.5h4.5L11.5 6v2.5' }),
          h('path', { d: 'M3.5 2.5v11h4.5' }),
          h('path', { d: 'M8 2.5V6h3.5' }),
          h('path', { d: 'M11.5 14V9M9.7 10.8 11.5 9l1.8 1.8' }),
        )
      }
      if (name === 'free') {
        // A question mark: a free session asks and moves nothing.
        return h('svg', common,
          h('circle', { cx: 8, cy: 8, r: 6 }),
          h('path', { d: 'M6.1 6.1a1.9 1.9 0 1 1 2.8 1.7c-.6.4-1 .9-1 1.5' }),
          h('circle', { cx: 8, cy: 11.5, r: 0.8, fill: 'currentColor', stroke: 'none' }),
        )
      }
      if (name === 'pin') {
        // A pushpin, in two drawings: waiting, it leans and stays outlined;
        // pinned, it stands upright, the head filled in the button's ink, the
        // point planted above a ground line. The tilt is drawn, not animated —
        // the state must read still even with motion reduced.
        const drawing = [
          h('path', { d: 'M5.6 2.2h4.8' }),
          h('path', { d: 'M8 2.2v3.4' }),
          h('path', pinned
            ? { d: 'M4.9 5.6h6.2l-1 3.2H5.9L4.9 5.6Z', fill: 'currentColor' }
            : { d: 'M4.9 5.6h6.2l-1 3.2H5.9L4.9 5.6Z' }),
          h('path', { d: 'M8 8.8v4.6' }),
        ]
        if (pinned) drawing.push(h('path', { d: 'M5.2 13.6h5.6' }))
        return h('svg', { ...common, className: 'missions-icon missions-icon-pin' },
          pinned ? drawing : h('g', { transform: 'rotate(-32 8 8)' }, drawing),
        )
      }
      if (name === 'resolve') {
        // Two branches joining one line: the conflict resolved in place. The
        // fork opens downwards, unlike squash's arms, so the two drawings do
        // not read as one gesture.
        return h('svg', common,
          h('path', { d: 'M3.2 13.2 8 8.4' }),
          h('path', { d: 'M12.8 13.2 8 8.4' }),
          h('path', { d: 'M8 8.4V2.8' }),
        )
      }
      if (name === 'push') {
        // An arrow leaving a tray: the branch's commits go to their remote.
        return h('svg', common,
          h('path', { d: 'M8 10.4V2.6' }),
          h('path', { d: 'M5.4 5.2 8 2.6l2.6 2.6' }),
          h('path', { d: 'M2.6 9.2v3.2a1 1 0 0 0 1 1h8.8a1 1 0 0 0 1-1V9.2' }),
        )
      }
      if (name === 'remove') {
        // A bin: the worktree's folder goes, its branch stays.
        return h('svg', common,
          h('path', { d: 'M2.6 4.6h10.8' }),
          h('path', { d: 'M6.4 4.6V2.8h3.2v1.8' }),
          h('path', { d: 'M4.2 4.6l.7 8.6a1 1 0 0 0 1 .9h4.2a1 1 0 0 0 1-.9l.7-8.6' }),
          h('path', { d: 'M6.8 7.2v4M9.2 7.2v4' }),
        )
      }
      if (name === 'split') {
        // One trunk forking into two: the mission's PR cut into a stack.
        return h('svg', common,
          h('path', { d: 'M8 13.6V8.4' }),
          h('path', { d: 'M8 8.4 3.4 3.8' }),
          h('path', { d: 'M8 8.4l4.6-4.6' }),
        )
      }
      if (name === 'squash') {
        // Three lines meeting on one line: the branch's commits folded into a
        // single commit, without losing what they carried.
        return h('svg', common,
          h('path', { d: 'M2.5 3.6 7.4 7.6' }),
          h('path', { d: 'M2.5 12.4 7.4 8.4' }),
          h('path', { d: 'M7.4 8h6.1' }),
        )
      }
      if (name === 'blind') {
        return h('svg', common,
          h('path', { d: 'M1.6 8s2.4-4 6.4-4 6.4 4 6.4 4-2.4 4-6.4 4S1.6 8 1.6 8Z' }),
          h('circle', { cx: 8, cy: 8, r: 2.2 }),
          h('path', { d: 'M2.4 13.6 13.6 2.4' }),
        )
      }
      // A play triangle: the step that moves the ticket.
      return h('svg', common, h('path', { d: 'M5.2 3.3 12.6 8l-7.4 4.7Z' }))
    }


    // L'onglet Workflows : un workflow se crée en trois champs — le titre, la
    // description et le type. La clé et le document en découlent, personne ne
    // les tape. Le parcours se lit ensuite dans deux onglets : Informations
    // (le modèle et ses bornes) et Graphe (les gestes et les arcs). Le fichier
    // ne porte aucune coordonnée — la géométrie se recalcule à chaque rendu
    // (`layoutWorkflow`), donc deux sauvegardes du même graphe donnent la même
    // image et le modèle reste lisible à la main.
    function WorkflowsView() {
      const [view, setView] = React.useState({ loading: true, error: null, workflows: [], actionFlows: [], writers: [], states: [] })
      const [step, setStep] = React.useState(() => {
        try {
          return filterStorage()?.getItem?.(STEP_KEY) ?? null
        } catch {
          return null
        }
      })
      const [draft, setDraft] = React.useState(null)
      const [chosen, setChosen] = React.useState(null)
      const [status, setStatus] = React.useState(null)
      const [saving, setSaving] = React.useState(false)
      const [arc, setArc] = React.useState({ from: '', to: '', when: '' })
      const [version, setVersion] = React.useState(0)
      const [baseline, setBaseline] = React.useState(null)
      const [selectedArc, setSelectedArc] = React.useState(null)
      const [tab, setTab] = React.useState('infos')
      const [creating, setCreating] = React.useState(false)
      const [form, setForm] = React.useState(WORKFLOW_FORM)
      const [formErrors, setFormErrors] = React.useState({})
      const [creatingBusy, setCreatingBusy] = React.useState(false)
      const [exitText, setExitText] = React.useState('')

      const load = React.useCallback(() => {
        fetch(WORKFLOWS_URL, { headers: { accept: 'application/json' } })
          .then((response) => response.json())
          .then((data) => {
            if (data?.error) throw new Error(data.error)
            setView({ loading: false, error: null, workflows: data?.workflows ?? [], actionFlows: data?.actionFlows ?? [], writers: data?.writers ?? [], states: data?.states ?? [] })
            setVersion((previous) => previous + 1)
          })
          .catch((error) => setView((previous) => ({ ...previous, loading: false, error: error?.message ?? 'read failed' })))
      }, [])

      React.useEffect(() => { load() }, [load])

      // L'entrée ouverte suit la session, comme l'onglet : fermer le panneau
      // sur la revue le rouvre sur la revue. Une clé que le dossier ne porte
      // plus retombe sur la première entrée de la liste. La même liste porte
      // les workflows puis les action flows ; le préfixe de la clé dit lequel.
      const entry = view.workflows.find((item) => item.workflow === step) ?? view.workflows[0] ?? null
      const flow = (view.actionFlows ?? []).find((item) => actionFlowKey(item.flow) === step) ?? null
      const selected = flow ?? entry
      const selectionSteps = [...view.workflows.map((item) => item.workflow), ...(view.actionFlows ?? []).map((item) => actionFlowKey(item.flow))]

      React.useEffect(() => {
        if (flow) {
          writeStep(filterStorage(), actionFlowKey(flow.flow), selectionSteps)
          return
        }
        if (!entry) {
          return
        }
        writeStep(filterStorage(), entry.workflow, selectionSteps)
      }, [flow && flow.flow, entry && entry.workflow, view.workflows, view.actionFlows])

      // Le brouillon suit l'entrée choisie : la réponse du serveur porte des
      // champs d'affichage (`errors`, `headings`, `file`, `summary`) que le
      // fichier ne contient pas. Un autre modèle rouvert repart sur
      // Informations.
      React.useEffect(() => {
        if (flow) {
          const model = actionFlowModelOf(flow)
          setDraft(model)
          setBaseline(model)
          setExitText('')
          setTab('infos')
          setChosen(null)
          setSelectedArc(null)
          setStatus(null)
          setArc({ from: '', to: '', when: '' })
          return
        }
        if (!entry) {
          setDraft(null)
          setBaseline(null)
          setExitText('')
          return
        }
        const model = modelOf(entry)
        setDraft(model)
        setBaseline(model)
        setExitText((model.exit ?? []).join(', '))
        setTab('infos')
        setChosen(null)
        setSelectedArc(null)
        setStatus(null)
        setArc({ from: '', to: '', when: '' })
      }, [flow && flow.flow, entry && entry.workflow, version])

      // Une retouche non enregistrée se voit : le panneau le dit et refuse
      // d'ouvrir la création par-dessus.
      const dirty = Boolean(baseline && draft) && JSON.stringify(draft) !== JSON.stringify(baseline)

      const patchNode = (key, value) => {
        if (!chosen) return
        setDraft((previous) => ({ ...previous, nodes: previous.nodes.map((node) => (node.id === chosen ? { ...node, [key]: value } : node)) }))
        setStatus(null)
      }

      const patchEdge = (from, to, key, value) => {
        setDraft((previous) => ({
          ...previous,
          edges: previous.edges.map((edge) => (edge.from === from && edge.to === to ? { ...edge, [key]: value } : edge)),
        }))
        setStatus(null)
      }

      // Le modèle garde ses bornes en liste ; l'écran les montre séparées par
      // des virgules. Chaque frappe relit la liste, sinon une sauvegarde
      // emporterait la valeur d'avant la dernière virgule.
      const parseExits = (text) => String(text ?? '').split(',').map((value) => value.trim()).filter(Boolean)
      const changeExitText = (value) => {
        setExitText(value)
        setDraft((previous) => (previous ? { ...previous, exit: parseExits(value) } : previous))
        setStatus(null)
      }

      const patchModel = (field, value) => {
        setDraft((previous) => (previous ? { ...previous, [field]: value } : previous))
        setStatus(null)
      }

      // Les listes d'un action flow (conditions, étapes, interdits) s'éditent
      // ligne par ligne : chaque geste remplace la liste, jamais un élément en
      // place, pour que le brouillon reste comparable au fichier lu.
      const patchFlowList = (field, index, value) => {
        setDraft((previous) => (previous
          ? { ...previous, [field]: previous[field].map((item, position) => (position === index ? value : item)) }
          : previous))
        setStatus(null)
      }

      const addFlowItem = (field, value) => {
        setDraft((previous) => (previous ? { ...previous, [field]: [...previous[field], value] } : previous))
        setStatus(null)
      }

      const removeFlowItem = (field, index) => {
        setDraft((previous) => (previous ? { ...previous, [field]: previous[field].filter((item, position) => position !== index) } : previous))
        setStatus(null)
      }

      const moveFlowStep = (index, offset) => {
        setDraft((previous) => {
          if (!previous) {
            return previous
          }
          const target = index + offset
          if (target < 0 || target >= previous.steps.length) {
            return previous
          }
          const steps = [...previous.steps]
          ;[steps[index], steps[target]] = [steps[target], steps[index]]
          return { ...previous, steps }
        })
        setStatus(null)
      }

      const labelOf = (id) => (draft?.nodes?.find((node) => node.id === id)?.label ?? id)
      const sectionOf = (id) => (draft?.nodes?.find((node) => node.id === id)?.section ?? '')
      const writerOf = (id) => (draft?.nodes?.find((node) => node.id === id)?.writer ?? '')
      const roleOf = (id) => {
        if (!entry) return null
        if (id === entry.entry) return 'initial'
        if ((entry.exit ?? []).includes(id)) return 'terminal'
        return 'intermédiaire'
      }

      const addGesture = () => {
        if (!draft || draft.kind === 'statuts') return
        track('workflow.gesture.add')
        const id = nextGestureId(draft)
        const heading = entry?.headings?.[0] ?? ''
        setDraft({ ...draft, nodes: [...draft.nodes, { id, label: 'Nouveau geste', section: heading, writer: view.writers[0] ?? 'session' }] })
        setSelectedArc(null)
        setChosen(id)
        setTab('graphe')
        setStatus(null)
      }

      const removeGesture = () => {
        if (!draft || !chosen) return
        track('workflow.gesture.remove')
        setDraft(withoutNode(draft, chosen))
        setChosen(null)
        setStatus(null)
      }

      // Un même couple (départ, arrivée) ne se double pas : l'arc se relit, il
      // ne s'ajoute pas. Réappliquer le couple met la condition à jour.
      const addArc = () => {
        if (!draft || !arc.from || !arc.to) { setStatus({ kind: 'error', message: 'Choisis un départ et une arrivée.' }); return }
        if (arc.from === arc.to) { setStatus({ kind: 'error', message: 'Un arc ne revient pas sur lui-même : passe par un autre point.' }); return }
        const exists = (draft.edges ?? []).some((edge) => edge.from === arc.from && edge.to === arc.to)
        track(exists ? 'workflow.arc.update' : 'workflow.arc.add')
        setDraft(upsertEdge(draft, arc.from, arc.to, arc.when.trim()))
        setArc({ from: '', to: '', when: '' })
        setStatus(null)
      }

      const openArc = (edge) => {
        setChosen(null)
        setSelectedArc({ from: edge.from, to: edge.to })
        setStatus(null)
      }

      const removeArc = (from, to) => {
        if (!draft) return
        track('workflow.arc.remove')
        setDraft(withoutEdge(draft, from, to))
        setSelectedArc(null)
        setStatus(null)
      }

      // Le serveur valide, dit non, et n'écrit rien : le bouton ne fait
      // qu'envoyer, jamais juger. Un action flow part sur sa propre route ; le
      // workflow garde la sienne, contrat inchangé.
      const save = () => {
        if (!draft || saving) return
        track('workflow.save')
        setSaving(true)
        setStatus(null)

        if (draft.kind === ACTION_FLOW_KIND) {
          fetch(ACTION_FLOW_MODEL_URL, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({ flow: draft.flow, model: draft }),
          })
            .then((response) => response.json().then((data) => ({ ok: response.ok, data })))
            .then(({ ok, data }) => {
              if (!ok) {
                setStatus({ kind: 'error', message: data?.error ?? 'save failed', errors: data?.errors ?? [] })
                return
              }
              if (data.entry) {
                const model = actionFlowModelOf(data.entry)
                setView((previous) => ({
                  ...previous,
                  actionFlows: (previous.actionFlows ?? []).map((item) => (item.flow === data.flow ? data.entry : item)),
                }))
                setDraft(model)
                setBaseline(model)
              }
              setStatus({ kind: 'ok', message: `Enregistré — ${data.file}` })
            })
            .catch((error) => setStatus({ kind: 'error', message: error?.message ?? 'save failed' }))
            .finally(() => setSaving(false))
          return
        }

        const { local, ...model } = draft
        fetch(WORKFLOW_MODEL_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ workflow: draft.workflow, model: { ...model, exit: parseExits(exitText) }, local: local === true }),
        })
          .then((response) => response.json().then((data) => ({ ok: response.ok, data })))
          .then(({ ok, data }) => {
            if (!ok) {
              setStatus({ kind: 'error', message: data?.error ?? 'save failed', errors: data?.errors ?? [] })
              return
            }
            if (data.entry) {
              const model = modelOf(data.entry)
              setView((previous) => ({
                ...previous,
                workflows: previous.workflows.map((item) => (item.workflow === data.workflow ? data.entry : item)),
              }))
              setDraft(model)
              setBaseline(model)
              setExitText((model.exit ?? []).join(', '))
            }
            setStatus({ kind: 'ok', message: `Enregistré — ${data.file}` })
          })
          .catch((error) => setStatus({ kind: 'error', message: error?.message ?? 'save failed' }))
          .finally(() => setSaving(false))
      }

      // Annuler rend le brouillon au dernier état lu sur le serveur : les
      // retouches non enregistrées partent, le fichier n'a jamais bougé.
      const revert = () => {
        if (!baseline) return
        if (baseline.kind === ACTION_FLOW_KIND) {
          setDraft({
            ...baseline,
            entry: [...(baseline.entry ?? [])],
            steps: [...(baseline.steps ?? [])],
            forbidden: [...(baseline.forbidden ?? [])],
          })
          setChosen(null)
          setSelectedArc(null)
          setStatus({ kind: 'ok', message: 'Modifications annulées.' })
          return
        }
        setDraft({
          ...baseline,
          nodes: (baseline.nodes ?? []).map((node) => ({ ...node })),
          edges: (baseline.edges ?? []).map((edge) => ({ ...edge })),
        })
        setExitText((baseline.exit ?? []).join(', '))
        setChosen(null)
        setSelectedArc(null)
        setStatus({ kind: 'ok', message: 'Modifications annulées.' })
      }

      // La création ne demande que ce que personne ne peut déduire : le titre,
      // la description et le type. La clé est le slug du titre, le document en
      // découle — les deux restent modifiables par l'API, jamais par l'écran.
      const updateForm = (field, value) => {
        setForm((previous) => ({ ...previous, [field]: value }))
        setFormErrors((previous) => ({ ...previous, [field]: undefined }))
      }

      const openCreate = () => {
        setTab('infos')
        if (dirty) {
          setStatus({ kind: 'error', message: 'Enregistre ou annule d’abord : la création partirait sur un brouillon non enregistré.' })
          return
        }
        setForm(WORKFLOW_FORM)
        setFormErrors({})
        setCreating(true)
      }

      const closeCreate = () => {
        setCreating(false)
        setFormErrors({})
      }

      const create = () => {
        if (creatingBusy) return
        const errors = {}
        if (!form.title.trim()) errors.title = 'Le titre est obligatoire.'
        if (form.description.trim().length > 280) errors.description = 'La description fait 280 caractères au plus.'
        if (Object.keys(errors).length) { setFormErrors(errors); return }
        setCreatingBusy(true)
        fetch(WORKFLOWS_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({
            title: form.title.trim(),
            description: form.description.trim(),
            kind: form.kind,
            local: form.local === true,
          }),
        })
          .then((response) => response.json().then((data) => ({ ok: response.ok, data })))
          .then(({ ok, data }) => {
            if (!ok) {
              const errors = {}
              for (const error of data?.errors ?? []) errors[error.field] = error.message
              setFormErrors(errors)
              return
            }
            setCreating(false)
            setStep(data.workflow)
            setTab('infos')
            setStatus({ kind: 'ok', message: `Créé — ${data.document}` })
            load()
          })
          .catch((error) => setStatus({ kind: 'error', message: error?.message ?? 'create failed' }))
          .finally(() => setCreatingBusy(false))
      }

      React.useEffect(() => {
        if (!creating) return
        const onKey = (event) => { if (event.key === 'Escape') setCreating(false) }
        document.addEventListener('keydown', onKey)
        return () => document.removeEventListener('keydown', onKey)
      }, [creating])

      // La création vit dans le panneau, jamais dans une modale : trois champs
      // seulement, le reste se déduit du titre ou se pose par défaut.
      const createForm = h('form', {
        className: 'wf-form wf-form--create',
        onSubmit: (event) => { event.preventDefault(); create() },
      },
        h('label', { className: 'wf-field' },
          h('span', null, 'Titre'),
          h('input', { value: form.title, autoFocus: true, 'aria-invalid': formErrors.title ? 'true' : 'false', onChange: (event) => updateForm('title', event.target.value) }),
          h('small', { className: 'wf-field-hint' }, 'la clé et le document s’en déduisent'),
          formErrors.title ? h('p', { className: 'wf-error', role: 'alert' }, formErrors.title) : null,
        ),
        h('label', { className: 'wf-field' },
          h('span', null, 'Description'),
          h('textarea', {
            value: form.description,
            rows: 3,
            maxLength: 280,
            placeholder: 'À quoi sert ce parcours',
            'aria-invalid': formErrors.description ? 'true' : 'false',
            onChange: (event) => updateForm('description', event.target.value),
          }),
          h('small', { className: 'wf-field-hint' }, 'trois lignes au moins, 280 caractères au plus'),
          formErrors.description ? h('p', { className: 'wf-error', role: 'alert' }, formErrors.description) : null,
        ),
        h('label', { className: 'wf-field' },
          h('span', null, 'Type'),
          h('select', { value: form.kind, onChange: (event) => updateForm('kind', event.target.value) },
            h('option', { value: 'etape' }, 'Étapes'),
            h('option', { value: 'statuts' }, 'Statuts'),
          ),
          formErrors.kind ? h('p', { className: 'wf-error', role: 'alert' }, formErrors.kind) : null,
        ),
        h('div', { className: 'wf-field' },
          Switch({
            label: 'Versionné',
            checked: form.local !== true,
            onChange: (value) => updateForm('local', !value),
          }),
          h('small', { className: 'wf-field-hint' }, form.local === true
            ? 'rangé sous workflows/local/, ignoré par git'
            : 'rangé sous workflows/model/, versionné'),
        ),
        formErrors.key ? h('p', { className: 'wf-error', role: 'alert' }, formErrors.key) : null,
        formErrors.document ? h('p', { className: 'wf-error', role: 'alert' }, formErrors.document) : null,
        h('div', { className: 'wf-form-actions' },
          h('button', { type: 'button', className: 'missions-btn', onClick: closeCreate }, 'Annuler'),
          h('button', { type: 'submit', className: 'missions-btn wf-primary', disabled: creatingBusy }, creatingBusy ? 'Création…' : 'Créer'),
        ),
      )

      const createPanel = h('div', { className: 'wf-panel' },
        h('div', { className: 'wf-panel-head' },
          h('div', null,
            h('h3', { className: 'wf-card-title' }, 'Nouveau workflow'),
            h('p', { className: 'wf-note' }, 'Le modèle et le document sont écrits sous workflows/, jamais à la place d’un fichier existant.'),
          ),
          h('button', { type: 'button', className: 'missions-drawer-close', 'aria-label': 'Fermer la création', 'data-tip': 'Fermer la création', onClick: closeCreate }, '×'),
        ),
        createForm,
      )

      // Deux attentes : la liste puis le modèle de l'entrée choisie. Entre les
      // deux, l'entrée existe et le brouillon n'est pas encore posé — lire
      // l'entrée du brouillon ici ferait tomber le panneau entier.
      if (!selected || !draft) {
        return h('div', { className: 'wf-view' },
          h('div', { className: 'wf-toolbar' },
            h('span', { className: 'wf-note' },
              view.loading ? 'Chargement du parcours…'
                : !selected ? view.error ?? 'Aucun modèle de workflow.'
                  : 'Chargement du modèle du parcours…'),
            h('div', { className: 'wf-actions' },
              h('button', { type: 'button', className: 'missions-btn', onClick: () => { track('workflow.reload'); return load() } }, 'Recharger'),
              h('button', { type: 'button', className: 'missions-btn wf-primary', onClick: openCreate }, 'Nouveau workflow'),
            ),
          ),
          creating ? createPanel : null,
        )
      }

      const isFlow = draft.kind === ACTION_FLOW_KIND
      const statuts = draft.kind === 'statuts'
      const selectedKey = isFlow ? actionFlowKey(draft.flow) : entry.workflow
      const prop = (label, value) => h('p', { className: 'wf-prop' }, h('span', null, label), h('code', null, value ?? '—'))
      const panelTab = (name, label) => h('button', {
        type: 'button',
        role: 'tab',
        className: `wf-tab${tab === name ? ' wf-tab--active' : ''}`,
        'aria-selected': tab === name ? 'true' : 'false',
        onClick: () => setTab(name),
      }, label)

      const toolbar = h('div', { className: 'wf-toolbar' },
        h('div', { className: 'wf-toolbar-head' },
          h('h2', { className: 'wf-overview-title', id: 'wf-overview-title' }, 'Workflows'),
          h('p', { className: 'wf-note' }, `${view.workflows.length} workflow(s) · ${(view.actionFlows ?? []).length} action flow(s) · le fichier YAML est la source, le panneau l’édite.`),
        ),
        h('div', { className: 'wf-actions' },
          h('button', { type: 'button', className: 'missions-btn', onClick: () => { track('workflow.reload'); return load() } }, 'Recharger'),
          h('button', { type: 'button', className: 'missions-btn', onClick: save, disabled: saving || !baseline }, saving ? 'Enregistrement…' : 'Enregistrer'),
          h('button', { type: 'button', className: 'missions-btn', onClick: revert, disabled: !baseline }, 'Annuler'),
          h('button', { type: 'button', className: 'missions-btn wf-primary', onClick: openCreate }, 'Nouveau workflow'),
        ),
      )

      const counts = (workflow) => (workflow.kind === 'statuts'
        ? `${workflow.counts?.nodes ?? workflow.nodes.length} états · ${workflow.counts?.edges ?? workflow.edges.length} événements`
        : `${workflow.counts?.nodes ?? workflow.nodes.length} gestes · ${workflow.counts?.edges ?? workflow.edges.length} arcs`)
      const flowCounts = (item) => `${item.counts?.entry ?? item.entry.length} conditions · ${item.counts?.steps ?? item.steps.length} étapes · ${item.counts?.forbidden ?? item.forbidden.length} interdits`

      // Une seule liste : les workflows d'abord, les action flows ensuite. Le
      // badge dit le type, le lien dit le nœud que le flow documente.
      const list = h('ul', { className: 'wf-list', 'aria-label': 'Workflows' },
        [
          ...view.workflows.map((workflow) => h('li', { key: workflow.workflow },
            h(Card, {
              as: 'button',
              variant: 'pick',
              type: 'button',
              interactive: true,
              pressed: workflow.workflow === selectedKey,
              onActivate: () => { track('workflow.step', workflow.workflow); setStep(workflow.workflow) },
              'data-workflow': workflow.workflow,
              'data-kind': workflow.kind,
            },
              h('span', { className: 'wf-pick-top' },
                h('span', { className: 'wf-pick-title' }, workflow.title || workflow.workflow),
                h('span', { className: 'wf-pick-badges' },
                  workflow.local ? h('span', { className: 'wf-pick-local' }, 'Local') : null,
                  h('span', { className: 'wf-pick-kind' }, WORKFLOW_KIND_LABELS[workflow.kind] ?? workflow.kind),
                ),
              ),
              h('span', { className: 'wf-pick-summary' }, workflow.description || workflow.summary || '—'),
              h('span', { className: 'wf-pick-meta' }, counts(workflow)),
              h('span', { className: 'wf-pick-flow' },
                h('code', null, workflow.entry ?? '?'),
                ' → ',
                h('code', null, (workflow.exit ?? []).join(' / ') || '?'),
              ),
            ),
          )),
          ...(view.actionFlows ?? []).map((item) => {
            const key = actionFlowKey(item.flow)
            return h('li', { key },
              h(Card, {
                as: 'button',
                variant: 'pick',
                type: 'button',
                interactive: true,
                pressed: key === selectedKey,
                onActivate: () => { track('workflow.step', key); setStep(key) },
                'data-flow': item.flow,
                'data-kind': ACTION_FLOW_KIND,
              },
                h('span', { className: 'wf-pick-top' },
                  h('span', { className: 'wf-pick-title' }, item.title || item.flow),
                  h('span', { className: 'wf-pick-badges' },
                    item.local ? h('span', { className: 'wf-pick-local' }, 'Local') : null,
                    h('span', { className: 'wf-pick-kind' }, ACTION_FLOW_LABEL),
                  ),
                ),
                h('span', { className: 'wf-pick-summary' }, item.description || '—'),
                h('span', { className: 'wf-pick-meta' }, flowCounts(item)),
                h('span', { className: 'wf-pick-flow' },
                  h('code', null, item.workflow || '?'),
                  ' › ',
                  h('code', null, item.action || '?'),
                ),
              ),
            )
          }),
        ],
      )

      const detailHead = h('div', { className: 'wf-detail-head' },
        h('div', null,
          h('h3', { className: 'wf-detail-title' }, draft.title || (isFlow ? draft.flow : entry.workflow)),
          h('p', { className: 'wf-note' }, isFlow
            ? `${draft.workflow || '?'} › ${draft.action || '?'} · section « ${draft.section || '?'} » · ${draft.writer || '?'} — ${selected.file}`
            : `${entry.document} — entrée ${entry.entry ?? '?'} · sortie(s) ${(entry.exit ?? []).join(', ') || '?'}`),
        ),
        h('span', { className: 'wf-pick-badges' },
          selected.local ? h('span', { className: 'wf-pick-local' }, 'Local') : null,
          isFlow
            ? h('span', { className: 'wf-pick-kind' }, ACTION_FLOW_LABEL)
            : statuts ? h('span', { className: 'wf-pick-kind' }, WORKFLOW_KIND_LABELS.statuts) : null,
        ),
      )

      const activeErrors = selected.errors ?? []
      const orphanSections = isFlow ? [] : (entry.orphanSections ?? [])
      const statusBlock = !status ? null : h('div', null,
        h('p', { className: status.kind === 'ok' ? 'wf-ok' : 'wf-error', role: 'status' }, status.message),
        (status.errors ?? []).map((error, index) => h('p', { key: `${error.code}-${index}`, className: 'wf-error' }, `${error.field} — ${error.message}`)),
      )

      // Un action flow n'a pas de graphe : sa fiche porte Informations et
      // Procédure, et la procédure se lit en liste numérotée. La gate, les
      // conditions, les interdits et la preuve s'éditent ligne par ligne.
      if (isFlow) {
        const flowRow = (field, index, label, extra = []) => h('div', { className: 'wf-flow-row', key: `${field}-${index}` },
          field === 'steps' ? h('span', { className: 'wf-flow-row-index' }, `${index + 1}.`) : null,
          h('input', {
            value: draft[field][index] ?? '',
            'aria-label': `${label} ${index + 1}`,
            onChange: (event) => patchFlowList(field, index, event.target.value),
          }),
          extra,
          h('button', { type: 'button', className: 'missions-btn', 'aria-label': `Supprimer ${label.toLowerCase()} ${index + 1}`, onClick: () => removeFlowItem(field, index) }, '×'),
        )

        const flowInformations = h('div', { className: 'wf-panel' },
          h('div', { className: 'wf-panel-head' },
            h('div', null,
              h('h3', { className: 'wf-card-title' }, 'Informations'),
              h('p', { className: 'wf-note' }, 'Ce que le flow dit de lui — le lien et la section viennent du nœud.'),
            ),
            dirty ? h('span', { className: 'wf-pick-kind' }, 'brouillon non enregistré') : null,
          ),
          h('div', { className: 'wf-form' },
            h('label', { className: 'wf-field' },
              h('span', null, 'Titre'),
              h('input', { value: draft.title ?? '', onChange: (event) => patchModel('title', event.target.value) }),
            ),
            h('label', { className: 'wf-field' },
              h('span', null, 'Description'),
              h('textarea', {
                value: draft.description ?? '',
                rows: 3,
                maxLength: 280,
                placeholder: 'À quoi sert cette procédure',
                onChange: (event) => patchModel('description', event.target.value),
              }),
              h('small', { className: 'wf-field-hint' }, 'trois lignes au moins, 280 caractères au plus'),
            ),
          ),
          h('div', { className: 'wf-props' },
            prop('Flow', draft.flow),
            prop('Workflow', draft.workflow),
            prop('Action', draft.action),
            prop('Section', draft.section),
            prop('Écrivain', draft.writer),
          ),
          h('p', { className: 'wf-note' }, 'Le flow, le workflow, l’action, la section et l’écrivain sont en lecture seule : ils viennent du nœud lié.'),
        )

        const flowProcedure = h('div', { className: 'wf-panel' },
          h('div', { className: 'wf-panel-head' },
            h('div', null,
              h('h3', { className: 'wf-card-title' }, 'Procédure'),
              h('p', { className: 'wf-note' }, 'Les conditions d’entrée, les étapes dans l’ordre, la gate, les interdits et la preuve de sortie.'),
            ),
            dirty ? h('span', { className: 'wf-pick-kind' }, 'brouillon non enregistré') : null,
          ),
          h('div', { className: 'wf-field' },
            h('span', null, 'Conditions d’entrée'),
            (draft.entry ?? []).map((condition, index) => flowRow('entry', index, 'Condition', [])),
            h('div', { className: 'wf-actions' },
              h('button', { type: 'button', className: 'missions-btn', onClick: () => addFlowItem('entry', '') }, 'Ajouter une condition'),
            ),
          ),
          h('div', { className: 'wf-field' },
            h('span', null, 'Étapes'),
            (draft.steps ?? []).map((step, index) => flowRow('steps', index, 'Étape', [
              h('button', { key: 'up', type: 'button', className: 'missions-btn', 'aria-label': `Monter l’étape ${index + 1}`, disabled: index === 0, onClick: () => moveFlowStep(index, -1) }, '↑'),
              h('button', { key: 'down', type: 'button', className: 'missions-btn', 'aria-label': `Descendre l’étape ${index + 1}`, disabled: index === (draft.steps ?? []).length - 1, onClick: () => moveFlowStep(index, 1) }, '↓'),
            ])),
            h('div', { className: 'wf-actions' },
              h('button', { type: 'button', className: 'missions-btn', onClick: () => addFlowItem('steps', 'Nouvelle étape') }, 'Ajouter une étape'),
            ),
          ),
          h('label', { className: 'wf-field' },
            h('span', null, 'Gate'),
            h('input', { value: draft.gate ?? '', placeholder: 'Ce qui doit être vrai pour avancer', onChange: (event) => patchModel('gate', event.target.value) }),
          ),
          h('div', { className: 'wf-field' },
            h('span', null, 'Interdits'),
            (draft.forbidden ?? []).map((item, index) => flowRow('forbidden', index, 'Interdit', [])),
            h('div', { className: 'wf-actions' },
              h('button', { type: 'button', className: 'missions-btn', onClick: () => addFlowItem('forbidden', '') }, 'Ajouter un interdit'),
            ),
          ),
          h('label', { className: 'wf-field' },
            h('span', null, 'Preuve de sortie'),
            h('textarea', { rows: 2, value: draft.proof ?? '', onChange: (event) => patchModel('proof', event.target.value) }),
          ),
          h('p', { className: 'wf-note' }, 'Le lien, la section et l’écrivain sont en lecture seule : ils se changent sur le nœud du workflow.'),
        )

        return h('div', { className: 'wf-view' },
          toolbar,
          activeErrors.length > 0
            ? h('div', null, activeErrors.map((error, index) => h('p', { key: `${error.code}-${index}`, className: 'wf-error' }, `${error.field} — ${error.message}`)))
            : null,
          statusBlock,
          list,
          detailHead,
          h('div', { className: 'wf-flow' },
            h('div', { className: 'wf-tabs', role: 'tablist', 'aria-label': 'Sections de l’action flow' },
              panelTab('infos', 'Informations'),
              panelTab('procedure', 'Procédure'),
            ),
            creating ? createPanel : (tab === 'infos' ? flowInformations : flowProcedure),
          ),
        )
      }

      const graph = layoutWorkflow(draft)
      const chosenNode = chosen ? draft.nodes.find((item) => item.id === chosen) ?? null : null
      const chosenEdge = selectedArc
        ? draft.edges.find((edge) => edge.from === selectedArc.from && edge.to === selectedArc.to) ?? null
        : null
      const clip = (text, max) => {
        const value = String(text ?? '')
        return value.length > max ? `${value.slice(0, max - 1)}…` : value
      }
      const headingTexts = (entry.headings ?? []).slice()
      const sectionChoices = chosenNode && chosenNode.section && !headingTexts.includes(chosenNode.section)
        ? [chosenNode.section, ...headingTexts]
        : headingTexts
      const ends = endPoints(draft)
      const incoming = (id) => draft.edges.filter((edge) => edge.to === id)
      const outgoing = (id) => draft.edges.filter((edge) => edge.from === id)
      const entryChoices = view.states.includes(draft.entry) ? view.states : [draft.entry, ...view.states]

      const informations = h('div', { className: 'wf-panel' },
        h('div', { className: 'wf-panel-head' },
          h('div', null,
            h('h3', { className: 'wf-card-title' }, 'Informations'),
            h('p', { className: 'wf-note' }, 'Ce que le parcours dit de lui — la clé et le document en découlent.'),
          ),
          dirty ? h('span', { className: 'wf-pick-kind' }, 'brouillon non enregistré') : null,
        ),
        h('div', { className: 'wf-form' },
          h('label', { className: 'wf-field' },
            h('span', null, 'Titre'),
            h('input', { value: draft.title ?? '', onChange: (event) => patchModel('title', event.target.value) }),
          ),
          h('label', { className: 'wf-field' },
            h('span', null, 'Description'),
            h('textarea', {
              value: draft.description ?? '',
              rows: 3,
              maxLength: 280,
              placeholder: 'À quoi sert ce parcours',
              onChange: (event) => patchModel('description', event.target.value),
            }),
            h('small', { className: 'wf-field-hint' }, 'trois lignes au moins, 280 caractères au plus'),
          ),
          h('label', { className: 'wf-field' },
            h('span', null, 'Entrée'),
            h('select', { value: draft.entry ?? '', onChange: (event) => patchModel('entry', event.target.value) },
              entryChoices.map((state) => h('option', { key: state, value: state }, state)),
            ),
          ),
          h('label', { className: 'wf-field' },
            h('span', null, 'Sorties'),
            h('input', { value: exitText, placeholder: 'done', onChange: (event) => changeExitText(event.target.value) }),
            h('small', { className: 'wf-field-hint' }, 'un ou plusieurs états, séparés par des virgules'),
          ),
          h('div', { className: 'wf-field' },
            Switch({
              label: 'Versionné',
              checked: draft.local !== true,
              onChange: (value) => patchModel('local', !value),
            }),
            h('small', { className: 'wf-field-hint' }, draft.local === true
              ? 'rangé sous workflows/local/, ignoré par git'
              : 'rangé sous workflows/model/, versionné'),
          ),
        ),
        h('div', { className: 'wf-props' },
          prop('Clé', draft.workflow),
          prop('Document', draft.document),
          prop('Type', WORKFLOW_KIND_LABELS[draft.kind] ?? draft.kind),
        ),
        h('p', { className: 'wf-note' }, 'La clé et le document se déduisent du titre : personne ne les tape.'),
      )

      const canvas = h('div', null,
        h('div', { className: 'wf-canvas-wrap' },
          graph.boxes.length === 0
            ? h('div', { className: 'wf-empty' },
                h('p', { className: 'wf-note' }, 'Graphe vide'),
                h('p', { className: 'wf-note' }, statuts
                  ? 'Aucun événement : ajoute un arc entre deux états pour relier le parcours.'
                  : 'Aucun geste : ajoute le premier point du parcours.'),
              )
            : h('svg', {
                className: 'wf-canvas',
                viewBox: `0 0 ${graph.width} ${graph.height}`,
                width: graph.width,
                height: graph.height,
                role: 'img',
                'aria-label': statuts
                  ? `${entry.title} — ${graph.boxes.length} états, ${graph.links.length} événements`
                  : `${entry.title} — ${graph.boxes.length} gestes, ${graph.links.length} arcs`,
              },
                h('defs', null,
                  h('marker', { id: 'wf-arrow', viewBox: '0 0 8 8', refX: 7, refY: 4, markerWidth: 7, markerHeight: 7, orient: 'auto-start-reverse' }, h('path', { d: 'M 0 0 L 8 4 L 0 8 z', fill: 'currentColor', opacity: 0.45 })),
                  h('marker', { id: 'wf-arrow-selected', viewBox: '0 0 8 8', refX: 7, refY: 4, markerWidth: 7, markerHeight: 7, orient: 'auto-start-reverse' }, h('path', { d: 'M 0 0 L 8 4 L 0 8 z', fill: 'currentColor' })),
                ),
                graph.links.map((link) => {
                  const selected = selectedArc && selectedArc.from === link.from && selectedArc.to === link.to
                  return h('g', {
                    key: `${link.from}→${link.to}`,
                    className: 'wf-link-group',
                    role: 'button',
                    tabIndex: 0,
                    'data-from': link.from,
                    'data-to': link.to,
                    'aria-label': `Événement de ${link.from} vers ${link.to}${link.when ? ` — ${link.when}` : ''}`,
                    onClick: () => { openArc(link); setTab('graphe') },
                    onKeyDown: (event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); openArc(link); setTab('graphe') } },
                  },
                    h('path', { className: 'wf-link-hit', d: link.path }),
                    h('path', {
                      className: `wf-link${link.back ? ' wf-link--back' : ''}${selected ? ' wf-link--selected' : ''}`,
                      d: link.path,
                      'marker-end': selected ? 'url(#wf-arrow-selected)' : 'url(#wf-arrow)',
                    }),
                    link.when ? h('text', {
                      className: `wf-link-label ${link.back ? 'wf-link-label--back' : 'wf-link-label--forward'}${selected ? ' wf-link-label--selected' : ''}`,
                      x: link.labelX,
                      y: link.labelY,
                      textAnchor: link.labelAnchor,
                    }, link.when) : null,
                  )
                }),
                graph.decisions.map((decision) => h('g', {
                  key: `decision-${decision.id}`,
                  className: 'wf-node-group wf-node-group--decision',
                  onClick: () => { setSelectedArc(null); setChosen(decision.id); setTab('graphe'); setStatus(null) },
                },
                  h('polygon', {
                    className: `wf-node wf-node--decision${decision.id === chosen ? ' wf-node--selected' : ''}`,
                    points: `${decision.x + decision.width / 2},${decision.y} ${decision.x + decision.width},${decision.y + decision.height / 2} ${decision.x + decision.width / 2},${decision.y + decision.height} ${decision.x},${decision.y + decision.height / 2}`,
                  }),
                )),
                graph.boxes.map((box) => {
                  const state = box.kind === 'etat'
                  const role = entry && box.id === entry.entry ? 'initial' : entry && (entry.exit ?? []).includes(box.id) ? 'terminal' : null
                  return h('g', {
                    key: box.id,
                    className: 'wf-node-group',
                    role: 'button',
                    tabIndex: 0,
                    'data-node': box.id,
                    'data-kind': box.kind,
                    'aria-label': `${state ? 'État' : 'Geste'} ${box.label}`,
                    onClick: () => { setSelectedArc(null); setChosen(box.id); setTab('graphe'); setStatus(null) },
                    onKeyDown: (event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); setSelectedArc(null); setChosen(box.id); setTab('graphe'); setStatus(null) } },
                  },
                    h('rect', { className: `wf-node wf-node--${box.kind}${box.id === chosen ? ' wf-node--selected' : ''}`, x: box.x, y: box.y, width: box.width, height: box.height, rx: 9 }),
                    state
                      ? [
                          role ? h('text', { key: 'badge', className: 'wf-node-badge', x: box.x + box.width / 2, y: box.y - 6, textAnchor: 'middle' }, role) : null,
                          h('text', { key: 'label', className: 'wf-node-label wf-node-label--center', x: box.x + box.width / 2, y: box.y + 15, textAnchor: 'middle' }, clip(box.label, 22)),
                          h('text', { key: 'id', className: 'wf-node-id', x: box.x + box.width / 2, y: box.y + 27, textAnchor: 'middle' }, box.id),
                        ]
                      : [
                          h('text', { key: 'label', className: 'wf-node-label', x: box.x + 10, y: box.y + 20 }, clip(box.label, 30)),
                          h('text', { key: 'section', className: 'wf-node-section', x: box.x + 10, y: box.y + 36 }, clip(`${sectionOf(box.id)} · ${writerOf(box.id)}`, 30)),
                        ],
                  )
                }),
              ),
        ),
        statuts
          ? h('div', { className: 'wf-legend', 'aria-label': 'Légende' },
              h('span', { className: 'wf-swatch wf-swatch--etat' }), 'état',
              h('span', { className: 'wf-swatch wf-swatch--initial' }), 'initial',
              h('span', { className: 'wf-swatch wf-swatch--terminal' }), 'terminal',
              h('span', { className: 'wf-swatch wf-swatch--back' }), 'arc retour',
            )
          : null,
      )

      const side = h('div', { className: 'wf-side' },
        chosenNode
          ? h('div', { className: 'wf-card' },
              h('div', { className: 'wf-card-title' }, statuts ? 'État' : 'Geste'),
              h('p', { className: 'wf-note' }, chosenNode.id),
              h('label', { className: 'wf-field' }, h('span', null, 'Libellé'), h('input', { value: chosenNode.label ?? '', onChange: (event) => patchNode('label', event.target.value) })),
              statuts
                ? h('label', { className: 'wf-field' }, h('span', null, 'Description'), h('textarea', { rows: 3, value: chosenNode.description ?? '', onChange: (event) => patchNode('description', event.target.value) }))
                : h('div', null,
                    h('label', { className: 'wf-field' }, h('span', null, 'Section du document'), h('select', { value: chosenNode.section ?? '', onChange: (event) => patchNode('section', event.target.value) }, sectionChoices.map((text) => h('option', { key: text, value: text }, text || '—')))),
                    h('label', { className: 'wf-field' }, h('span', null, 'Écrivain'), h('select', { value: chosenNode.writer ?? '', onChange: (event) => patchNode('writer', event.target.value) }, view.writers.map((writer) => h('option', { key: writer, value: writer }, writer)))),
                    h('label', { className: 'wf-field' }, h('span', null, 'Condition'), h('input', { value: chosenNode.condition ?? '', placeholder: 'Quand ce geste a lieu', onChange: (event) => patchNode('condition', event.target.value) })),
                    h('label', { className: 'wf-field' }, h('span', null, 'Artefact'), h('input', { value: chosenNode.artifact ?? '', placeholder: 'Ce que le geste produit', onChange: (event) => patchNode('artifact', event.target.value) })),
                    h('label', { className: 'wf-field' }, h('span', null, 'Porte'), h('input', { value: chosenNode.gate ?? '', placeholder: 'Ce qui doit être vrai pour avancer', onChange: (event) => patchNode('gate', event.target.value) })),
                  ),
              h('div', { className: 'wf-props' },
                prop('Identifiant', chosenNode.id),
                prop('Rôle', roleOf(chosenNode.id)),
                statuts ? prop('Tracker', chosenNode.tracker) : null,
              ),
              h('p', { className: 'wf-note' }, statuts
                ? 'Identifiant, rôle et tracker sont en lecture seule : ils viennent du vocabulaire du workspace.'
                : `Entrants : ${incoming(chosenNode.id).map((edge) => edge.from).join(', ') || '—'} · Sortants : ${outgoing(chosenNode.id).map((edge) => edge.to).join(', ') || '—'}`),
              statuts
                ? null
                : h('div', { className: 'wf-actions' }, h('button', { type: 'button', className: 'missions-btn', onClick: removeGesture }, 'Supprimer le geste')),
            )
          : chosenEdge
            ? h('div', { className: 'wf-card' },
                h('div', { className: 'wf-card-title' }, 'Événement'),
                h('p', { className: 'wf-note' }, `${labelOf(chosenEdge.from)} → ${labelOf(chosenEdge.to)}`),
                h('div', { className: 'wf-props' },
                  prop('De', chosenEdge.from),
                  prop('Vers', chosenEdge.to),
                ),
                h('label', { className: 'wf-field' }, h('span', null, 'Quand (condition)'), h('input', { value: chosenEdge.when ?? '', placeholder: 'ce qui déclenche l’arc', onChange: (event) => patchEdge(chosenEdge.from, chosenEdge.to, 'when', event.target.value) })),
                h('label', { className: 'wf-field' }, h('span', null, 'Écrivain'),
                  h('select', { value: chosenEdge.writer ?? '', onChange: (event) => patchEdge(chosenEdge.from, chosenEdge.to, 'writer', event.target.value) },
                    h('option', { value: '' }, '—'),
                    view.writers.map((writer) => h('option', { key: writer, value: writer }, writer)),
                  )),
                h('label', { className: 'wf-field' }, h('span', null, 'Artefact'), h('input', { value: chosenEdge.artifact ?? '', onChange: (event) => patchEdge(chosenEdge.from, chosenEdge.to, 'artifact', event.target.value) })),
                h('label', { className: 'wf-field' }, h('span', null, 'Porte'), h('input', { value: chosenEdge.gate ?? '', onChange: (event) => patchEdge(chosenEdge.from, chosenEdge.to, 'gate', event.target.value) })),
                h('p', { className: 'wf-note' }, 'Le couple départ/arrivée est en lecture seule : supprime l’arc et repose-le pour le changer.'),
                h('div', { className: 'wf-actions' }, h('button', { type: 'button', className: 'missions-btn', onClick: () => removeArc(chosenEdge.from, chosenEdge.to) }, 'Supprimer l’arc')),
              )
            : h('div', { className: 'wf-card' },
                h('div', { className: 'wf-card-title' }, 'Graphe'),
                h('p', { className: 'wf-note' }, statuts ? 'Clique un état ou un événement pour ouvrir son détail.' : 'Clique un geste ou un arc pour ouvrir son détail.'),
                h('p', { className: 'wf-note' }, `Écrivains : ${view.writers.join(', ') || '—'}`),
                h('p', { className: 'wf-note' }, statuts
                  ? `${draft.nodes.length} états · ${draft.edges.length} événements`
                  : `${draft.nodes.length} gestes · ${draft.edges.length} arcs`),
                statuts
                  ? h('div', null,
                      h('div', { className: 'wf-card-title' }, 'Mapping tracker'),
                      h('table', { className: 'wf-map-table' },
                        h('thead', null, h('tr', null, h('th', null, 'État'), h('th', null, 'Tracker'))),
                        h('tbody', null, draft.nodes.map((node) => h('tr', { key: node.id }, h('td', null, node.label), h('td', null, h('code', null, node.tracker ?? '—'))))),
                      ),
                    )
                  : h('div', { className: 'wf-actions' }, h('button', { type: 'button', className: 'missions-btn', onClick: addGesture }, 'Ajouter un geste')),
              ),

        h('div', { className: 'wf-card' },
          h('div', { className: 'wf-card-title' }, statuts ? 'Événements' : 'Arcs'),
          draft.edges.length === 0
            ? h('p', { className: 'wf-note' }, statuts ? 'Aucun événement.' : 'Aucun arc.')
            : h('div', null, draft.edges.map((edge) => h('div', {
                key: `${edge.from}→${edge.to}`,
                className: 'wf-arc',
                role: 'button',
                tabIndex: 0,
                title: 'Ouvrir le détail de cet arc',
                onClick: () => openArc(edge),
                onKeyDown: (event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); openArc(edge) } },
              },
                h('span', null, `${labelOf(edge.from)} → ${labelOf(edge.to)}`),
                edge.when ? h('span', { className: 'wf-arc-when' }, edge.when) : null,
                h('button', { type: 'button', className: 'wf-arc-del', 'aria-label': 'Supprimer l’arc', 'data-tip': 'Supprimer l’arc', onClick: (event) => { event.stopPropagation(); removeArc(edge.from, edge.to) } }, '×'),
              ))),
          h('label', { className: 'wf-field' }, h('span', null, 'Du'), h('select', { value: arc.from, onChange: (event) => setArc({ ...arc, from: event.target.value }) }, h('option', { value: '' }, '—'), ends.map((end) => h('option', { key: `from-${end.id}`, value: end.id }, end.id)))),
          h('label', { className: 'wf-field' }, h('span', null, 'Au'), h('select', { value: arc.to, onChange: (event) => setArc({ ...arc, to: event.target.value }) }, h('option', { value: '' }, '—'), ends.map((end) => h('option', { key: `to-${end.id}`, value: end.id }, end.id)))),
          h('label', { className: 'wf-field' }, h('span', null, 'Quand (facultatif)'), h('input', { value: arc.when, placeholder: 'si …', onChange: (event) => setArc({ ...arc, when: event.target.value }) })),
          h('div', { className: 'wf-actions' },
            h('button', { type: 'button', className: 'missions-btn', onClick: addArc }, draft.edges.some((edge) => edge.from === arc.from && edge.to === arc.to && arc.from && arc.to) ? 'Mettre à jour l’arc' : 'Ajouter l’arc'),
          ),
        ),
      )

      // Le canevas reste visible ; le panneau se docke à droite et ses onglets
      // ne changent que sa colonne, jamais le dessin.
      const dock = h('div', { className: 'wf-side' },
        h('div', { className: 'wf-tabs', role: 'tablist', 'aria-label': 'Sections du workflow' },
          panelTab('infos', 'Informations'),
          panelTab('graphe', 'Graphe'),
        ),
        tab === 'infos' ? (creating ? createPanel : informations) : side,
      )

      return h('div', { className: 'wf-view' },
        toolbar,
        activeErrors.length > 0
          ? h('div', null, activeErrors.map((error, index) => h('p', { key: `${error.code}-${index}`, className: 'wf-error' }, `${error.field} — ${error.message}`)))
          : null,
        orphanSections.length > 0
          ? h('p', { className: 'wf-note' }, `Sans geste : ${orphanSections.join(' · ')}`)
          : null,
        statusBlock,
        list,
        detailHead,
        h('div', { className: 'wf-layout' }, canvas, dock),
      )
    }

    /**
     * The playbook section: the rail of the four steps and the transversal
     * page, then the open page. Reading shows the markdown the host rendered;
     * writing shows the source, and the host judges the save. The panel never
     * re-reads a rule: it shows the gate the host computed.
     */
    function PlaybookView() {
      const [view, setView] = React.useState({ loading: true, error: null, pages: [] })
      const [chosen, setChosen] = React.useState(null)
      const [doc, setDoc] = React.useState(null)
      const [draft, setDraft] = React.useState(null)
      const [baseline, setBaseline] = React.useState(null)
      const [mode, setMode] = React.useState('read')
      const [status, setStatus] = React.useState(null)
      const [pageError, setPageError] = React.useState(null)
      const [saving, setSaving] = React.useState(false)
      const [pending, setPending] = React.useState(null)
      const [attempt, setAttempt] = React.useState(0)

      const load = React.useCallback(() => {
        fetch(PLAYBOOKS_URL, { headers: { accept: 'application/json' } })
          .then((response) => response.json())
          .then((data) => {
            if (data?.error) throw new Error(data.error)
            const pages = data?.pages ?? []
            setView({ loading: false, error: null, pages })
            // The session's page takes over on load: a value the list no
            // longer carries falls back to the first page.
            setChosen((current) => current ?? readPlaybookPage(filterStorage(), pages.map((entry) => entry.page)))
          })
          .catch((error) => setView((previous) => ({ ...previous, loading: false, error: error?.message ?? 'lecture impossible' })))
      }, [])

      React.useEffect(() => { load() }, [load])

      // The open page follows the session like the workflow step: a reopened
      // panel lands on the page being edited, and an unknown page falls back to
      // the first — never to an empty editor.
      const page = view.pages.find((entry) => entry.page === chosen) ?? view.pages[0] ?? null
      const steps = view.pages.filter((entry) => entry.step !== null)
      const supports = view.pages.filter((entry) => entry.step === null)
      const stepNumber = page === null ? 0 : steps.findIndex((entry) => entry.page === page.page) + 1

      React.useEffect(() => {
        if (!page) return
        writePlaybookPage(filterStorage(), page.page, view.pages.map((entry) => entry.page))
      }, [page && page.page, view.pages])

      // The page arrives whole — text for Écrire, HTML and gate for Lire — or
      // not at all: the view never shows the previous page's text in its place.
      React.useEffect(() => {
        if (!page) {
          setDoc(null)
          setDraft(null)
          setBaseline(null)
          return
        }
        let current = true
        setPageError(null)
        fetch(`${PLAYBOOK_PAGE_URL}?page=${encodeURIComponent(page.page)}`, { headers: { accept: 'application/json' } })
          .then((response) => response.json().then((data) => ({ ok: response.ok, data })))
          .then(({ ok, data }) => {
            if (!current) return
            if (!ok) {
              const message = data?.error ?? 'lecture impossible'
              setPageError(message)
              setStatus({ kind: 'error', message })
              return
            }
            setDoc(data)
            setDraft(data.text ?? '')
            setBaseline(data.text ?? '')
            setMode('read')
            setStatus(null)
          })
          .catch((error) => {
            if (!current) return
            const message = error?.message ?? 'lecture impossible'
            setPageError(message)
            setStatus({ kind: 'error', message })
          })
        return () => { current = false }
      }, [page && page.page, attempt])

      // An unsaved edit shows itself and opens the only question the screen
      // asks: abandon or stay. Nothing is sent before Enregistrer — the file
      // does not move on a keystroke.
      const dirty = baseline !== null && draft !== baseline

      const openPage = (next) => {
        if (!next || next.page === page?.page || saving) return
        if (dirty) {
          setPending({ page: next.page })
          return
        }
        setChosen(next.page)
        setDoc(null)
        setDraft(null)
        setBaseline(null)
        setStatus(null)
      }

      // The confirmation is inline, never a system box: Abandonner loads the
      // asked page (or the reading mode), Continuer l'édition keeps the draft.
      const discardDraft = () => {
        if (saving) return
        if (pending?.mode === 'read') {
          setMode('read')
          setDraft(baseline)
          setPending(null)
          setStatus(null)
          return
        }
        setChosen(pending?.page ?? null)
        setDoc(null)
        setDraft(null)
        setBaseline(null)
        setMode('read')
        setPending(null)
        setStatus(null)
      }

      const keepEditing = () => setPending(null)

      const showWrite = () => {
        if (mode === 'write') return
        setMode('write')
        setStatus(null)
      }

      const showRead = () => {
        if (mode === 'read' || saving) return
        if (dirty) {
          setPending({ mode: 'read' })
          return
        }
        setMode('read')
        setStatus(null)
      }

      // The host judges, says no, and writes nothing: the button only sends
      // the text and the version it read. The answer carries the new version,
      // the rendered page and the gate, so nothing is reread after a save.
      const save = () => {
        if (!page || doc === null || draft === null || saving || !dirty) return
        setSaving(true)
        setStatus(null)
        fetch(PLAYBOOK_PAGE_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ page: page.page, text: draft, mtimeMs: doc.mtimeMs }),
        })
          .then((response) => response.json().then((data) => ({ ok: response.ok, data })))
          .then(({ ok, data }) => {
            if (!ok) {
              setStatus({ kind: 'error', message: data?.error ?? 'enregistrement impossible', errors: data?.errors ?? [] })
              return
            }
            setBaseline(draft)
            setDoc({ ...doc, ...data, text: draft })
            setView((previous) => ({
              ...previous,
              pages: previous.pages.map((entry) => (entry.page === page.page ? { ...entry, ...data } : entry)),
            }))
            const heure = savedAt(data.mtimeMs)
            setStatus({ kind: 'ok', message: `Enregistré — ${data.file}${heure ? ` à ${heure}` : ''}` })
          })
          .catch((error) => setStatus({ kind: 'error', message: error?.message ?? 'enregistrement impossible' }))
          .finally(() => setSaving(false))
      }

      React.useEffect(() => {
        if (mode !== 'write') return undefined
        if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return undefined
        const onKey = (event) => {
          if (!(event.metaKey || event.ctrlKey) || String(event.key).toLowerCase() !== 's') return
          event.preventDefault()
          save()
        }
        document.addEventListener('keydown', onKey)
        return () => document.removeEventListener('keydown', onKey)
      }, [mode, dirty, saving, draft, doc, page])

      // Annuler returns the draft to the last saved state: the edits go away,
      // the file never moved.
      const revert = () => {
        if (baseline === null) return
        setDraft(baseline)
        setStatus({ kind: 'ok', message: 'Modifications annulées.' })
      }

      const savedAt = (value) => {
        if (!value) return ''
        const date = new Date(value)
        return Number.isNaN(date.getTime()) ? '' : date.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })
      }

      const stateLabel = (entry) => {
        if (entry.exists === false) return 'fichier absent'
        const entryState = entry.stateLine?.entry
        const exitState = entry.stateLine?.exit
        if (!entryState && !exitState) return 'toutes les étapes'
        return `${entryState ?? '—'} → ${exitState ?? '—'}`
      }

      const stepButton = (entry, number, marker = String(number).padStart(2, '0')) => h('button', {
        key: entry.page,
        type: 'button',
        className: `pb-step${entry.exists === false ? ' pb-step--missing' : ''}`,
        disabled: saving,
        'aria-current': entry.page === page?.page ? 'true' : 'false',
        onClick: () => openPage(entry),
      },
        h('span', { className: 'pb-step-num' }, marker),
        h('span', { className: 'pb-step-body' },
          h('span', { className: 'pb-step-name' }, entry.title ?? entry.page),
          h('span', { className: 'pb-step-states' }, stateLabel(entry)),
        ),
        h('span', { className: 'pb-step-lines' }, `${entry.lines ?? 0} l.`),
      )

      // The page the host refused says why, and offers the page a session can
      // open right away: never a spinner that never ends.
      const fallback = pageError
        ? view.pages.find((entry) => entry.exists && entry.page !== page?.page) ?? null
        : null

      if (!page || draft === null || doc === null) {
        return h('div', { className: 'pb-view' },
          h('p', { className: 'pb-note' },
            view.loading ? 'Chargement du playbook…'
              : view.error ?? pageError ?? (!page ? 'Aucune page de playbook.' : 'Chargement de la page…')),
          h('div', { className: 'pb-actions' },
            h('button', { type: 'button', className: 'missions-btn', onClick: () => { load(); setAttempt((current) => current + 1) } }, 'Recharger'),
            fallback
              ? h('button', { type: 'button', className: 'missions-btn pb-primary', onClick: () => openPage(fallback) }, `Ouvrir « ${fallback.page} »`)
              : null,
          ),
        )
      }

      const sectionsOk = (doc.sections ?? []).filter((section) => section.ok).length
      const sectionsTotal = (doc.sections ?? []).length
      const budget = doc.lines ?? 0
      const maxBudget = doc.maxLines ?? 0
      const full = maxBudget > 0 && budget === maxBudget
      const over = maxBudget > 0 && budget > maxBudget
      const budgetClass = over ? ' pb-chip--warn pb-chip--bad' : full ? ' pb-chip--warn' : ''
      const stepPage = page.step !== null
      const kicker = stepNumber > 0 ? `Étape ${stepNumber} sur 4 · Playbook` : 'Transversal · Playbook'

      return h('div', { className: 'pb-view' },
        h('div', { className: 'pb-path-layout' },
          h('nav', { className: 'pb-path', 'aria-label': 'Parcours du playbook' },
            h('div', { className: 'pb-path-kicker' }, 'Parcours'),
            h('div', { className: 'pb-steps' }, steps.map((entry, index) => stepButton(entry, index + 1))),
            supports.length === 0
              ? null
              : h('div', { className: 'pb-path-support' },
                  h('div', { className: 'pb-path-kicker' }, 'Transversal'),
                  h('div', { className: 'pb-steps' }, supports.map((entry) => stepButton(entry, 0, '§'))),
                ),
          ),
          h('div', { className: 'pb-main' },
            h('div', { className: 'pb-page-head' },
              h('div', { className: 'pb-page-head-main' },
                h('div', { className: 'pb-kicker' }, kicker),
                h('h2', { className: 'pb-page-title' }, doc.title ?? page.title ?? page.page),
                h('p', { className: 'pb-page-meta' },
                  h('code', null, doc.file ?? page.file),
                  h('span', { className: 'pb-sep' }, '·'),
                  h('span', null, `${budget} lignes`),
                ),
              ),
              h('div', { className: 'pb-page-actions' },
                h('div', { className: 'pb-seg', role: 'group', 'aria-label': 'Mode de lecture' },
                  h('button', { type: 'button', disabled: saving, 'aria-pressed': mode === 'read' ? 'true' : 'false', onClick: showRead }, 'Lire'),
                  h('button', { type: 'button', disabled: saving, 'aria-pressed': mode === 'write' ? 'true' : 'false', onClick: showWrite }, 'Écrire'),
                ),
                mode === 'write' && dirty ? h('span', { className: 'pb-dirty' }, 'Brouillon non enregistré') : null,
                mode === 'write'
                  ? h('button', { type: 'button', className: 'missions-btn', disabled: saving || !dirty, onClick: revert }, 'Annuler')
                  : null,
                mode === 'write'
                  ? h('button', { type: 'button', className: 'missions-btn pb-primary', disabled: saving || !dirty, onClick: save }, saving ? 'Enregistrement…' : 'Enregistrer')
                  : null,
              ),
            ),
            h('div', { className: 'pb-contract' },
              stepPage
                ? h('span', { className: 'pb-pill' }, `Entrée · ${doc.stateLine?.entry ?? '—'}`)
                : null,
              stepPage ? h('span', { className: 'pb-arrow' }, '→') : null,
              stepPage
                ? h('span', { className: 'pb-pill' }, `Sortie · ${doc.stateLine?.exit ?? '—'}`)
                : null,
              stepPage ? h('span', { className: 'pb-sep' }, '·') : null,
              h('span', null,
                stepPage ? 'Document de l’étape ' : 'Page transversale, lue à toutes les étapes',
                stepPage ? h('code', null, doc.document?.path ?? '—') : null,
              ),
            ),
            h('div', { className: 'pb-gate' },
              h('span', { className: `pb-chip${sectionsOk === sectionsTotal && sectionsTotal > 0 ? '' : ' pb-chip--bad'}` },
                h('span', { className: 'pb-dot' }),
                `${sectionsOk} / ${sectionsTotal} sections`,
              ),
              stepPage
                ? h('span', { className: `pb-chip${doc.stateLine?.ok ? '' : ' pb-chip--bad'}` },
                    h('span', { className: 'pb-dot' }),
                    doc.stateLine?.ok ? 'ligne d’état conforme' : 'ligne d’état non conforme',
                  )
                : null,
              stepPage && doc.document?.path
                ? h('span', { className: `pb-chip${doc.document?.ok ? '' : ' pb-chip--bad'}` },
                    h('span', { className: 'pb-dot' }),
                    doc.document?.ok ? 'document de l’étape cité' : 'document de l’étape absent',
                  )
                : null,
              h('span', { className: `pb-chip${budgetClass}` },
                h('span', { className: 'pb-dot' }),
                h('span', { className: 'pb-chip-n' }, `${budget} / ${maxBudget}`),
                over ? ' lignes — plafond dépassé' : full ? ' lignes — plafond atteint' : ' lignes',
              ),
            ),
            pending
              ? h('div', { className: 'pb-confirm', role: 'alertdialog', 'aria-label': 'Modifications non enregistrées' },
                  h('p', { className: 'pb-confirm-text' },
                    pending.mode === 'read'
                      ? `« ${page.page} » a des modifications non enregistrées. Les abandonner pour repasser en lecture ?`
                      : `« ${page.page} » a des modifications non enregistrées. Les abandonner pour ouvrir « ${pending.page} » ?`),
                  h('div', { className: 'pb-confirm-actions' },
                    h('button', { type: 'button', className: 'missions-btn', onClick: keepEditing }, 'Continuer l’édition'),
                    h('button', { type: 'button', className: 'missions-btn pb-primary', onClick: discardDraft }, 'Abandonner'),
                  ),
                )
              : null,
            status
              ? h('div', { className: `pb-status pb-status--${status.kind}`, role: status.kind === 'error' ? 'alert' : 'status' },
                  h('p', { className: 'pb-status-text' }, status.message ?? ''),
                  (status.errors ?? []).length > 0
                    ? h('ul', { className: 'pb-errors' }, (status.errors ?? []).map((error) => h('li', { key: error }, error)))
                    : null,
                )
              : null,
            mode === 'write'
              ? h('label', { className: 'pb-field' },
                  h('span', null, 'Markdown de la page'),
                  h('textarea', {
                    className: 'pb-text',
                    value: draft,
                    spellCheck: false,
                    onChange: (event) => { setDraft(event.target.value); setStatus(null) },
                  }),
                )
              : h('article', { className: 'pb-doc', dangerouslySetInnerHTML: { __html: doc.html ?? '' } }),
          ),
        ),
      )
    }

    /**
     * One row of the repositories view: the clone's name, its branch, the
     * state of its working tree, and the commit it last moved on. The whole
     * row is the button — the tab's job is to get a repository open, not to
     * list it completely.
     *
     * A worktree carries its three gestures at the end of the row: send its
     * branch to its remote, bring that branch into the main checkout, then
     * remove the folder. The destructive one comes last, and all three wait
     * while any of them runs.
     */
    function RepositoryRow({ repository, now, onOpen, onPush, onAdopt, onRemove, menuOpen = false, onMenu = () => {}, busy = false, locked = false }) {
      const state = repositoryState(repository)
      const branch = repositoryBranch(repository)
      const commit = repositoryCommit(repository)
      const age = repository.lastCommit ? relativeAge(repository.lastCommit.date, now) : ''
      // `main` is the principal of a linked checkout: `{ name, path }`
      // on a worktree, `null` on a clone. A name is only there when the
      // principal is a row of this list — otherwise the switch has no target.
      const main = repository.main ?? null
      const mainName = main?.name ?? null
      const mainPath = main?.path ?? null
      // A checkout with no branch has nothing to send: the button stays there,
      // disarmed, and its tooltip says why. The principal is not consulted —
      // a push reads the worktree alone. `main` is refused as well: the send
      // rewrites its branch's upstream under a lease, and the trunk is the one
      // branch it must never write.
      const hasBranch = !repository.detached && Boolean(repository.branch)
      const upstream = repository.upstream ?? null
      const pushesMain = repository.branch === PROTECTED_BRANCH
      const pushTitle = !hasBranch
        ? 'This worktree has a detached HEAD: there is no branch to push'
        : pushesMain
          ? `${PROTECTED_BRANCH} is never pushed: this worktree is on it`
          : (upstream
              ? `Push ${branch} to ${upstream} — force-with-lease, refused if it moved`
              : `Push ${branch} to origin and set its upstream`)
      // The title says what the click does, not just where the main checkout
      // is: it moves a branch and removes this folder.
      const switchTitle = mainPath
        ? (mainName ? `Bring ${repository.name} into ${mainName} (${mainPath}) — the worktree folder is removed` : `outside the workspace root : ${mainPath}`)
        : 'main worktree unknown'
      const removeTitle = `Remove ${repository.name} (${branch}) — its branch is kept`
      return h('li', { className: 'missions-repo-rowitem', 'aria-busy': busy ? 'true' : 'false' },
        h('button', {
          type: 'button',
          className: 'missions-repo missions-repo-grid',
          'data-repository': repository.name,
          title: repository.error ? `${repository.path ?? repository.name} — ${repository.error}` : repository.path,
          'aria-label': `${repository.name}, ${branch}, ${state.label}${commit ? `, ${commit}` : ''}`,
          onClick: () => onOpen(repository),
        },
          h('span', { className: 'missions-repo-name' },
            h('span', { className: 'missions-repo-name-text' }, repository.name),
            repository.kind === 'worktree' ? h('span', { className: 'missions-repo-kind' }, 'worktree') : null,
            repository.declared ? h('span', { className: 'missions-repo-kind' }, 'declared') : null,
          ),
          h('span', { className: 'missions-repo-branch' }, branch),
          h('span', {
            className: 'missions-repo-state',
            'data-dirty': state.dirty ? 'true' : 'false',
            'data-error': state.error ? 'true' : 'false',
          }, state.label),
          h('span', { className: 'missions-repo-commit missions-col-commit' }, commit),
          h('span', { className: 'missions-repo-age' }, age),
        ),
        repository.kind === 'worktree'
          ? h('span', { className: 'missions-repo-menu-anchor' },
              h('button', {
                type: 'button',
                className: 'missions-repo-menu',
                'aria-haspopup': 'menu',
                'aria-expanded': menuOpen ? 'true' : 'false',
                'aria-label': `Actions for the worktree ${repository.name}`,
                title: `Actions for the worktree ${repository.name}`,
                disabled: locked,
                onClick: () => onMenu(menuOpen ? null : repository.name),
              }, '⋯'),
              menuOpen
                ? h('div', { className: 'missions-menu missions-menu--row', role: 'menu', 'aria-label': `Actions for ${repository.name}` },
                    h('button', {
                      type: 'button',
                      role: 'menuitem',
                      className: 'missions-menu-item',
                      disabled: !hasBranch || pushesMain || locked,
                      onClick: () => {
                        onMenu(null)
                        if (hasBranch && !pushesMain) onPush(repository)
                      },
                    },
                      h('span', { className: 'missions-menu-label' }, 'Push'),
                      h('span', { className: 'missions-menu-desc' }, pushTitle),
                    ),
                    h('button', {
                      type: 'button',
                      role: 'menuitem',
                      className: 'missions-menu-item',
                      disabled: !mainName || locked,
                      onClick: () => {
                        onMenu(null)
                        if (mainName) onAdopt(repository)
                      },
                    },
                      h('span', { className: 'missions-menu-label' }, 'Bring into main'),
                      h('span', { className: 'missions-menu-desc' }, switchTitle),
                    ),
                    h('button', {
                      type: 'button',
                      role: 'menuitem',
                      className: 'missions-menu-item missions-menu-item--danger',
                      disabled: locked,
                      onClick: () => {
                        onMenu(null)
                        onRemove(repository)
                      },
                    },
                      h('span', { className: 'missions-menu-label' }, 'Remove worktree'),
                      h('span', { className: 'missions-menu-desc' }, removeTitle),
                    ),
                  )
                : null,
            )
          : h('span', { className: 'missions-repo-main-slot', 'aria-hidden': 'true' }),
      )
    }

    /**
     * The repositories tab: the clones and worktrees of the workspace root.
     *
     * The list shows one kind at a time: the clones at rest, because a worktree
     * is a second checkout of a repository already there, then the worktrees
     * alone once the session's switch asks for them. The head keeps counting
     * the whole scan — the filter is about what the rows show, not about what
     * git found; a root with no worktree, switch on, says so instead of falling
     * back to the clones. The switch lives in
     * session storage: a view switch brings the choice back, the window
     * closing drops it.
     *
     * It is the one tab that writes, and only through a worktree row's three
     * buttons: one POST per gesture, then the workspace read again. The two
     * checkout gestures ask first; the push destroys nothing and goes in one
     * click. Reading it stays free — the scan is what the list costs, and it
     * runs on every open.
     *
     * The scan starts when the tab opens, not when the panel mounts: forty
     * clones are two git calls each, and a panel that scanned on every mount
     * would pay for a view nobody is looking at. It also means every opening
     * of the tab shows the workspace as it is now — the list is never served
     * from a cache.
     */
    /**
     * The repositories bar: a free-text search and the working-tree states the
     * displayed list answers.
     *
     * The state menu carries a count per state, frozen on the list the switch
     * shows — what the bar can find, not what it found. The Clear button only
     * exists while something is set, so the bar at rest stays two controls.
     */
    function RepositoriesFilters({ filters, counts, onChange, onClear }) {
      return h('div', { className: 'missions-filters missions-repos-filters' },
        h('label', { className: 'missions-search' },
          h('svg', { width: 13, height: 13, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, 'aria-hidden': 'true' },
            h('circle', { cx: 7, cy: 7, r: 4.6 }),
            h('path', { d: 'M10.4 10.4 14 14', strokeLinecap: 'round' }),
          ),
          h('input', {
            type: 'search',
            value: filters.query,
            placeholder: 'Filter by name, branch or commit…',
            'aria-label': 'Filter repositories',
            onChange: (event) => onChange({ ...filters, query: event.target.value }),
          }),
        ),
        h(ChecklistFilter, {
          label: 'State',
          value: filters.state,
          options: REPOSITORY_FILTER_OPTIONS,
          labels: REPOSITORY_FILTER_LABELS,
          counts,
          allLabel: 'All states',
          onChange: (state) => onChange({ ...filters, state }),
        }),
        hasActiveRepositoryFilters(filters)
          ? h('button', { type: 'button', className: 'missions-clear', onClick: onClear }, 'Clear')
          : null,
      )
    }

    function RepositoriesView({ theme, onOpen, onRemoved = () => {} }) {
      const [scan, setScan] = React.useState({ loading: true, data: null, error: null })
      // The tab's writes: the last gesture, its state and the sentence it
      // shows — then the counter that reads the workspace again, because the
      // checkouts it listed before the click are not the ones git now has.
      const [gesture, setGesture] = React.useState(null)
      const [reload, setReload] = React.useState(0)
      // The list shows one kind at a time: All, the clones, or the worktrees.
      // The segments are the tab's own reading, not a setting that outlives it.
      const [segment, setSegment] = React.useState('all')
      const [filters, setFilters] = React.useState(() => readRepositoryFilters(filterStorage()))
      // The menu of one worktree's named actions, and the panel's confirmation.
      const [menu, setMenu] = React.useState(null)
      const [dialog, setDialog] = React.useState(null)

      React.useEffect(() => {
        let alive = true
        fetch(REPOSITORIES_URL, { headers: { accept: 'application/json' } })
          .then(async (response) => {
            const data = await response.json().catch(() => ({}))
            if (!response.ok) throw new Error(data?.error ?? `scan failed (${response.status})`)
            return data
          })
          .then((data) => {
            if (alive) setScan({ loading: false, data, error: null })
          })
          .catch((error) => {
            if (alive) setScan({ loading: false, data: null, error: error?.message ?? String(error) })
          })
        return () => { alive = false }
        // A finished gesture bumps `reload`: the tab then reads the workspace
        // again instead of showing the checkouts as they were.
      }, [reload])

      if (scan.error) {
        return h('div', { className: 'missions-repos' },
          h('div', { className: 'missions-repos-error', role: 'alert' },
            h('b', null, 'The scan failed. '),
            h('span', null, scan.error),
          ),
        )
      }
      if (!scan.data) return h(PanelLoader, { theme })

      const data = scan.data
      const rows = sortRepositories(data.repositories)
      // The sort runs once on the whole scan; the segment only filters it, so
      // every kind keeps the same order.
      const clones = rows.filter((repository) => repository.kind !== 'worktree')
      const worktrees = rows.filter((repository) => repository.kind === 'worktree')
      const repositories = segment === 'clones' ? clones : segment === 'worktrees' ? worktrees : rows
      const counts = repositoryFilterCounts(repositories)
      const visible = filterRepositories(repositories, filters)
      const cleanable = cleanableWorktrees(worktrees)
      const segments = [
        { id: 'all', label: 'All', count: rows.length },
        { id: 'clones', label: 'Clones', count: clones.length },
        { id: 'worktrees', label: 'Worktrees', count: worktrees.length },
      ]
      const emptyLabel = segment === 'clones'
        ? 'No clone in the workspace root.'
        : segment === 'worktrees'
          ? 'No worktree in the workspace root.'
          : 'No repository in the workspace root.'
      const emptyHint = data.root ? `Scanned ${data.root}.` : 'The host did not name the root it scanned.'
      const applyFilters = (next) => {
        setFilters(next)
        writeRepositoryFilters(filterStorage(), next)
      }
      const clearFilters = () => applyFilters({ query: '', state: null })
      const changeSegment = (next) => {
        track('repository.kind', next)
        setSegment(next)
      }
      const now = Date.now()
      const missing = Array.isArray(data.errors) ? data.errors : []
      // The panel's own confirmation, one at a time: it names the worktree, its
      // branch and its path, which a browser prompt could not.
      const ask = (options) => new Promise((resolve) => setDialog({ ...options, resolve }))
      const answer = (value) => {
        const current = dialog
        setDialog(null)
        current?.resolve(value)
      }
      const post = async (url, name, acceptIgnored) => {
        const response = await fetch(url, {
          method: 'POST',
          headers: { accept: 'application/json', 'content-type': 'application/json' },
          body: JSON.stringify(acceptIgnored ? { name, acceptIgnored: true } : { name }),
        })
        const body = await response.json().catch(() => ({}))
        return { response, body }
      }
      // Ignored files go with the folder without git saying so: the host names
      // them, and a second yes is what deletes them.
      const ignoredRefusal = (name, body) => {
        const held = Array.isArray(body.files) && body.files.length ? ` (${body.files.join(', ')})` : ''
        const noun = body.files?.length === 1 ? 'entry' : 'entries'
        return {
          noun,
          question: `${name} also holds ignored ${noun}${held} that git deletes with the folder.\n\nRemove them with it?`,
        }
      }

      // Bringing a worktree back is the tab's first write: it asks first, then
      // tells the host what to do and reads the workspace again.
      const adoptWorktree = async (worktree) => {
        if (!worktree || !worktree.main?.name) return
        const mainName = worktree.main.name
        const branch = worktree.branch || 'its branch'
        const question = `${mainName} will check out ${branch}, and the worktree ${worktree.name} (${worktree.path}) will be removed. Both trees must be clean: one uncommitted change refuses the switch.`
        if (!(await ask({ title: `Bring ${branch} into ${mainName}`, body: question, confirmLabel: 'Bring into main' }))) return
        track('repository.action', 'adopt')
        track('repository.adopt', worktree.name)
        setGesture({ name: worktree.name, state: 'running', message: `Bringing ${branch} into ${mainName}…` })
        try {
          let { response, body } = await post(REPOSITORY_ADOPT_URL, worktree.name, false)
          if (!response.ok && body?.ignored) {
            const refused = ignoredRefusal(worktree.name, body)
            if (!(await ask({
              title: `Ignored entries in ${worktree.name}`,
              body: refused.question,
              confirmLabel: 'Remove them too',
              danger: true,
            }))) {
              setGesture({ name: worktree.name, state: 'error', message: `Nothing was removed: ${worktree.name} still holds ignored ${refused.noun}.` })
              return
            }
            ;({ response, body } = await post(REPOSITORY_ADOPT_URL, worktree.name, true))
          }
          if (!response.ok) throw new Error(body?.error ?? `switch failed (${response.status})`)
          const held = body.branch ?? branch
          const where = body.main?.name ?? mainName
          setGesture({
            name: worktree.name,
            state: body.removed === false ? 'partial' : 'done',
            message: body.removed === false
              ? `${where} now holds ${held}, but the worktree ${worktree.name} stayed${body.reason ? `: ${body.reason}` : '.'}`
              : `${where} now holds ${held}; the worktree ${worktree.name} is gone.`,
          })
          // The drawer of that worktree has no folder left to describe — but a
          // folder git kept still has one.
          if (body.removed !== false) onRemoved(worktree)
        } catch (error) {
          setGesture({ name: worktree.name, state: 'error', message: error?.message ?? String(error) })
        }
        // A refusal changed nothing, a partial switch did: read again anyway.
        setReload((value) => value + 1)
      }

      // Removing a worktree's folder keeps its branch: the tab's other write,
      // with the same questions and the same second yes on ignored entries.
      const removeWorktree = async (worktree) => {
        if (!worktree?.name) return
        const branch = worktree.branch || 'its branch'
        const question = `Only the folder goes: the branch ${branch} is kept. A worktree with uncommitted changes refuses the removal.`
        if (!(await ask({ title: `Remove the worktree ${worktree.name}`, body: `${worktree.path}\n\n${question}`, confirmLabel: 'Remove worktree', danger: true }))) return
        track('repository.action', 'remove')
        track('repository.remove', worktree.name)
        setGesture({ name: worktree.name, state: 'running', message: `Removing ${worktree.name}…` })
        try {
          let { response, body } = await post(REPOSITORY_REMOVE_URL, worktree.name, false)
          if (!response.ok && body?.ignored) {
            const refused = ignoredRefusal(worktree.name, body)
            if (!(await ask({
              title: `Ignored entries in ${worktree.name}`,
              body: refused.question,
              confirmLabel: 'Remove them too',
              danger: true,
            }))) {
              setGesture({ name: worktree.name, state: 'error', message: `Nothing was removed: ${worktree.name} still holds ignored ${refused.noun}.` })
              return
            }
            ;({ response, body } = await post(REPOSITORY_REMOVE_URL, worktree.name, true))
          }
          if (!response.ok) throw new Error(body?.error ?? `remove failed (${response.status})`)
          setGesture({
            name: worktree.name,
            state: 'done',
            message: `The worktree ${worktree.name} is gone; the branch ${branch} is kept.`,
          })
          // The drawer of that folder has nothing left to describe: the panel
          // closes it, and the scan below drops the row.
          onRemoved(worktree)
        } catch (error) {
          setGesture({ name: worktree.name, state: 'error', message: `Not removed: ${error?.message ?? String(error)}` })
        }
        setReload((value) => value + 1)
      }

      // Sending a worktree's branch is the tab's third write, and the only one
      // that leaves the machine. It asks nothing: the lease is the guard, and
      // the banner says what git did. A push has four honest endings — a send
      // under a lease, a first send that set the upstream, nothing to send, and
      // a branch behind the one it names — and the banner says which one
      // happened, never a patched `ahead`.
      const pushedMessage = (body, held, upstream) => {
        if (body.pushed !== false) {
          return body.forced
            ? `Pushed ${held} to ${upstream} (force-with-lease).`
            : `Pushed ${held} to ${upstream}.`
        }
        if (body.upToDate === false) {
          const commits = Number(body.behind) || 0
          return `Nothing to push: ${held} is behind ${upstream} by ${commits} commit${commits === 1 ? '' : 's'}.`
        }
        return `Nothing to push: ${held} is up to date with ${upstream}.`
      }

      const pushWorktree = async (worktree) => {
        if (!worktree?.name) return
        const branch = worktree.branch || 'its branch'
        const target = worktree.upstream ?? 'origin'
        track('repository.action', 'push')
        track('repository.push', worktree.name)
        setGesture({ name: worktree.name, state: 'running', message: `Pushing ${branch} to ${target}…` })
        try {
          const { response, body } = await post(REPOSITORY_PUSH_URL, worktree.name, false)
          if (!response.ok) throw new Error(body?.error ?? `push failed (${response.status})`)
          setGesture({
            name: worktree.name,
            state: 'done',
            message: pushedMessage(body, body.branch ?? branch, body.upstream ?? target),
          })
        } catch (error) {
          setGesture({ name: worktree.name, state: 'error', message: `Not pushed: ${error?.message ?? String(error)}` })
        }
        // A refusal changed nothing, a push moved the remote: read again anyway,
        // so the row shows what git says and never a patched `ahead`.
        setReload((value) => value + 1)
      }

      // The cleanup is a loop of single removals, never one bulk command: the
      // host re-reads each checkout and refuses the ones that moved since the
      // scan. A refusal is reported, not forced; the branches stay.
      const cleanUpWorktrees = async () => {
        if (running !== null) return
        const list = cleanableWorktrees(worktrees)
        if (list.length === 0) return
        const confirmed = await ask({
          title: 'Clean up the merged worktrees',
          body: `Remove ${list.length} clean worktree(s) whose branch has nothing left ahead of its upstream. Their branches are kept, and the host re-reads every checkout before removing it:\n\n${list.map((row) => `${row.name} — ${row.branch} (${row.path})`).join('\n')}`,
          confirmLabel: `Clean up ${list.length}`,
          danger: true,
        })
        if (!confirmed) return
        track('repository.cleanup', String(list.length))
        setGesture({ name: 'cleanup', state: 'running', message: `Cleaning up ${list.length} worktree(s)…` })
        const removed = []
        const kept = []
        for (const worktree of list) {
          try {
            const { response, body } = await post(REPOSITORY_REMOVE_URL, worktree.name, false)
            if (!response.ok) kept.push(`${worktree.name} (${body?.error ?? response.status})`)
            else {
              removed.push(worktree.name)
              onRemoved(worktree)
            }
          } catch (error) {
            kept.push(`${worktree.name} (${error?.message ?? error})`)
          }
        }
        setGesture({
          name: 'cleanup',
          state: kept.length > 0 ? (removed.length > 0 ? 'partial' : 'error') : 'done',
          message: `Cleaned up ${removed.length} worktree(s); ${kept.length} kept${kept.length > 0 ? `: ${kept.join(', ')}` : ''}. Branches are kept.`,
        })
        setReload((value) => value + 1)
      }

      const running = gesture?.state === 'running' ? gesture.name : null

      return h('div', { className: 'missions-repos' },
        gesture
          ? h('div', {
              className: `missions-repos-gesture is-${gesture.state}`,
              role: gesture.state === 'error' ? 'alert' : 'status',
              'aria-live': 'polite',
            }, gesture.message)
          : null,
        h('div', { className: 'missions-repos-head' },
          h('span', { className: 'missions-repos-total' }, scanLabel(data)),
          h('div', { className: 'missions-repos-headtools' },
            data.root ? h('span', { className: 'missions-repos-root', title: data.root }, data.root) : null,
            h('button', {
              type: 'button',
              className: 'missions-btn missions-cleanup',
              disabled: cleanable.length === 0 || running !== null,
              title: cleanable.length === 0
                ? 'No clean, merged worktree to clean up'
                : `Clean up ${cleanable.length} clean worktree(s); their branches are kept`,
              onClick: cleanUpWorktrees,
            }, cleanable.length > 0 ? `Clean up (${cleanable.length})` : 'Clean up'),
          ),
        ),
        h('div', { className: 'missions-segments', role: 'group', 'aria-label': 'Repository kinds' },
          segments.map((entry) => h('button', {
            key: entry.id,
            type: 'button',
            className: 'missions-segment',
            'aria-pressed': segment === entry.id ? 'true' : 'false',
            onClick: () => changeSegment(entry.id),
          },
            h('span', { className: 'missions-segment-label' }, entry.label),
            h('span', { className: 'missions-segment-count' }, String(entry.count)),
          )),
        ),
        repositories.length === 0
          ? h('div', { className: 'missions-dash-empty' },
              h('p', null, emptyLabel),
              h('p', { className: 'missions-dash-empty-hint' }, emptyHint),
            )
          : h(React.Fragment, null,
              h(RepositoriesFilters, { filters, counts, onChange: applyFilters, onClear: clearFilters }),
              h('div', { className: 'missions-repo-head', 'aria-hidden': 'true' },
                h('div', { className: 'missions-repo-headgrid missions-repo-grid' },
                  h('span', null, 'Repository'),
                  h('span', null, 'Branch'),
                  h('span', null, 'State'),
                  h('span', { className: 'missions-col-commit' }, 'Last commit'),
                  h('span', null, 'Age'),
                ),
                h('span', { className: 'missions-repo-headmain' }),
              ),
              visible.length === 0
                ? h('div', { className: 'missions-dash-empty' },
                    h('p', null, 'No repository matches these filters.'),
                    h('p', { className: 'missions-dash-empty-hint' },
                      h('button', { type: 'button', className: 'missions-clear', onClick: clearFilters }, 'Clear filters'),
                    ),
                  )
                : h('ul', { className: 'missions-rows' },
                    visible.map((repository) => h(RepositoryRow, {
                      key: repository.name,
                      repository,
                      now,
                      onOpen,
                      onPush: pushWorktree,
                      onAdopt: adoptWorktree,
                      onRemove: removeWorktree,
                      menuOpen: menu === repository.name,
                      onMenu: setMenu,
                      busy: running === repository.name,
                      locked: running !== null,
                    })),
                  ),
            ),
        dialog
          ? h(ConfirmDialog, {
              title: dialog.title,
              confirmLabel: dialog.confirmLabel,
              danger: dialog.danger === true,
              onCancel: () => answer(false),
              onConfirm: () => answer(true),
            }, h('p', { className: 'missions-confirm-paragraph' }, dialog.body))
          : null,
        missing.length > 0
          ? h('p', { className: 'missions-repos-note' },
              `${missing.length === 1 ? 'One repository was' : `${missing.length} repositories were`} left unreadable: `,
              missing.map((error) => error.name).join(', '),
              '. The scan did not stop for them.',
            )
          : null,
      )
    }

    /**
     * One JSON read of the host. A refusal carries the host's own sentence:
     * the drawer shows "fatal: …", not a status code it cannot explain.
     */
    async function readRoute(url) {
      const response = await fetch(url, { headers: { accept: 'application/json' } })
      const data = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(data?.error ?? `read failed (${response.status})`)
      return data
    }

    /**
     * The drawer of one repository: its path, its remote, its upstream, where
     * it stands against it — then, on its own tab, one branch's history.
     *
     * Each section is read when it is opened: the detail is two git calls, a
     * history page one. Reading both at mount would spend them on a tab
     * nobody opened.
     */
    function RepositoryDrawer({ repository, services, workspaceId, onClose, theme }) {
      const [detail, setDetail] = React.useState({ loading: true, data: null, error: null })
      const [section, setSection] = React.useState('details')
      const [history, setHistory] = React.useState({ loading: false, more: false, data: null, error: null })
      // The drawer's one session: the last gesture's failure, said in one
      // short line — a successful open tears the panel down before a note
      // could be read, so the happy path says nothing.
      const [note, setNote] = React.useState(null)
      // The rare gesture lives in one named menu, like the mission drawer's.
      const [moreOpen, setMoreOpen] = React.useState(false)
      // The linked checkouts of this repository, read from the workspace scan
      // when the Worktrees section opens; kept after, like the history.
      const [worktreesView, setWorktreesView] = React.useState({ loading: false, data: null, error: null })

      // Another repository is another drawer: its sections start over.
      React.useEffect(() => {
        setSection('details')
      }, [repository.name])

      React.useEffect(() => {
        let alive = true
        readRoute(`${REPOSITORY_URL}?name=${encodeURIComponent(repository.name)}`)
          .then((data) => {
            if (alive) setDetail({ loading: false, data, error: null })
          })
          .catch((error) => {
            if (alive) setDetail({ loading: false, data: null, error: error?.message ?? String(error) })
          })
        return () => { alive = false }
      }, [repository.name])

      // A page is ten commits wide on the host's side; "Show more" adds the
      // next one to what the tab already holds, never replaces it. Changing
      // branch starts again: the old pages belong to another ref, so the new
      // page replaces them — the selector stays while it is read.
      const historyRun = React.useRef(0)
      const loadHistory = React.useCallback((branch, skip, append = false) => {
        const query = new URLSearchParams({ name: repository.name, skip: String(skip) })
        if (branch) query.set('branch', branch)
        const run = historyRun.current + 1
        historyRun.current = run
        setHistory((previous) => ({ ...previous, loading: !append, more: append, error: null }))
        return readRoute(`${REPOSITORY_HISTORY_URL}?${query}`)
          .then((data) => {
            if (historyRun.current !== run) return
            setHistory((previous) => ({
              loading: false,
              more: false,
              error: null,
              data: append && previous.data
                ? { ...data, commits: [...previous.data.commits, ...data.commits] }
                : data,
            }))
          })
          .catch((error) => {
            if (historyRun.current !== run) return
            setHistory((previous) => ({
              ...previous,
              loading: false,
              more: false,
              error: error?.message ?? String(error),
            }))
          })
      }, [repository.name])

      // The section is read the first time it opens, and kept after: coming
      // back to it must not pay the git calls again.
      React.useEffect(() => {
        if (section !== 'history' || history.data) return
        loadHistory(null, 0)
      }, [section, repository.name])

      // The linked checkouts are a read of the workspace, not of this
      // repository alone: the scan already carries every worktree's principal.
      React.useEffect(() => {
        if (section !== 'worktrees' || worktreesView.data !== null || worktreesView.loading) return undefined
        let alive = true
        setWorktreesView({ loading: true, data: null, error: null })
        readRoute(REPOSITORIES_URL)
          .then((data) => {
            if (!alive) return
            const rows = Array.isArray(data?.repositories) ? data.repositories : []
            setWorktreesView({
              loading: false,
              error: null,
              data: rows.filter((row) => row?.kind === 'worktree'
              && (row?.main?.name === repository.name || row?.main?.path === repository.path)),
            })
          })
          .catch((error) => {
            if (alive) setWorktreesView({ loading: false, data: [], error: error?.message ?? String(error) })
          })
        return () => { alive = false }
      }, [section, repository.name])

      React.useEffect(() => {
        const onKey = (event) => {
          if (event.key === 'Escape') onClose()
        }
        document.addEventListener('keydown', onKey)
        return () => document.removeEventListener('keydown', onKey)
      }, [onClose])

      const shown = detail.data ?? repository
      const state = repositoryState(shown)
      const conflict = shown.conflict === true
      const ahead = Number(shown.ahead ?? 0)
      const behind = Number(shown.behind ?? 0)
      const upstreamLine = shown.upstream ? `${ahead} ahead · ${behind} behind` : 'no upstream'

      // The drawer's one gesture: open a session in the workspace whose path
      // is this checkout, so the session runs where the conflicts are. The
      // panel writes no git: the prompt asks, the session resolves.
      const prompt = repositoryConflictPrompt(repository)
      const conflictSessionTitle = `${repository.name} - Fix conflicts`
      const openConflictSession = async () => {
        track('repository.resolve')
        try {
          const { prefilledBy, openedBy, uiError } = await openMissionSession(
            services, prompt, workspaceId, repository.path, conflictSessionTitle,
          )
          if (uiError) {
            setNote(`Session not opened: ${uiError}`)
          } else if (!openedBy && !prefilledBy) {
            setNote('Session created — pick it in the sidebar.')
          }
        } catch (error) {
          setNote(`Session not opened: ${error?.message ?? error}`)
        }
      }

      // Le second geste du volet : replier la branche de mission en un commit,
      // dans le workspace dont le chemin est ce dépôt. Le panneau n'écrit pas
      // de git : le prompt demande, la session replie. Le bouton garde sa
      // place tant que le détail est inconnu — le geste ne bouge pas, il
      // attend ou dit pourquoi il ne peut pas.
      const squashLabel = 'Squash the mission branch into one commit'
      const squashBlocker = detail.loading
        ? 'Reading the repository…'
        : detail.error
          ? 'The repository could not be read'
          : shown.detached || !shown.branch
            ? 'Detached HEAD — no branch to squash'
            : null
      const squashPrompt = repositorySquashPrompt(shown)
      const openSquashSession = async () => {
        track('repository.action', 'squash')
        track('repository.squash')
        try {
          const { prefilledBy, openedBy, uiError } = await openMissionSession(services, squashPrompt, workspaceId, shown.path)
          if (uiError) {
            setNote(`Session not opened: ${uiError}`)
          } else if (!openedBy && !prefilledBy) {
            setNote('Session created — pick it in the sidebar.')
          }
        } catch (error) {
          setNote(`Session not opened: ${error?.message ?? error}`)
        }
      }

      return h('aside', {
        className: 'missions-drawer',
        role: 'complementary',
        'aria-label': `Repository ${repository.name}`,
      },
        h('div', { className: 'missions-drawer-head' },
          h('div', null,
            h('div', { className: 'missions-drawer-key' }, shown.kind === 'worktree' ? 'worktree' : 'clone'),
            h('h2', { className: 'missions-drawer-title' }, repository.name),
          ),
          h('button', { type: 'button', className: 'missions-drawer-close', onClick: onClose, 'aria-label': 'Close', 'data-tip': 'Close' },
            h('svg', { width: '14', height: '14', viewBox: '0 0 14 14', fill: 'none', 'aria-hidden': 'true' },
              h('path', { d: 'M3 3l8 8M11 3l-8 8', stroke: 'currentColor', strokeWidth: '1.4', strokeLinecap: 'round' }),
            ),
          ),
        ),
        h('div', { className: 'missions-repo-tabs', role: 'tablist', 'aria-label': 'Repository sections' },
          REPOSITORY_TABS.map((entry) => h('button', {
            key: entry.id,
            type: 'button',
            role: 'tab',
            id: `missions-repo-tab-${entry.id}`,
            className: 'missions-repo-tab',
            'aria-selected': section === entry.id ? 'true' : 'false',
            'aria-controls': `missions-repo-panel-${entry.id}`,
            onClick: () => { track(`repository.tab.${entry.id}`); setSection(entry.id) },
          }, entry.label)),
        ),
        h('div', {
          className: 'missions-drawer-panel',
          role: 'tabpanel',
          id: `missions-repo-panel-${section}`,
          'aria-labelledby': `missions-repo-tab-${section}`,
        },
          detail.error
            ? h('div', { className: 'missions-repos-error', role: 'alert' }, detail.error)
            : !detail.data
              ? h(PanelLoader, { theme })
              : section === 'worktrees'
                ? h('section', { className: 'missions-repo-worktrees', 'aria-label': 'Linked worktrees' },
                    worktreesView.data === null && worktreesView.error === null
                      ? h(PanelLoader, { theme })
                      : worktreesView.error
                        ? h('div', { className: 'missions-repos-error', role: 'alert' }, worktreesView.error)
                        : (worktreesView.data ?? []).length === 0
                          ? h('p', { className: 'missions-drawer-note' }, 'No worktree of this repository in the workspace root.')
                          : h('ul', { className: 'missions-rows' },
                              (worktreesView.data ?? []).map((worktree) => h('li', { key: worktree.name, className: 'missions-rowitem' },
                                h('div', { className: 'missions-repo-worktree-row' },
                                  h('span', { className: 'missions-repo-name' }, worktree.name),
                                  h('span', { className: 'missions-repo-branch' }, repositoryBranch(worktree)),
                                  h('span', { className: 'missions-repo-state', 'data-dirty': repositoryState(worktree).dirty ? 'true' : 'false' }, repositoryState(worktree).label),
                                  h('span', { className: 'missions-repo-root', title: worktree.path }, worktree.path),
                                ),
                              )),
                            ),
                  )
                : section === 'history'
                ? h(RepositoryHistory, {
                    history,
                    theme,
                    onBranch: (branch) => { track('repository.branch', branch); return loadHistory(branch, 0) },
                    onMore: () => {
                      track('repository.more')
                      return loadHistory(history.data?.branch ?? null, history.data?.commits?.length ?? 0, true)
                    },
                  })
                : h(React.Fragment, null,
                      h('dl', { className: 'missions-props' },
                        h(DrawerRow, { label: 'Path', value: shown.path }),
                        h(DrawerRow, { label: 'Branch', value: repositoryBranch(shown) }),
                        h(DrawerRow, { label: 'State', value: state.label }),
                        h(DrawerRow, { label: 'Remote', value: shown.remote ?? 'no remote' }),
                        h(DrawerRow, { label: 'Upstream', value: shown.upstream ?? 'none' }),
                        h(DrawerRow, { label: 'Against upstream', value: upstreamLine }),
                      ),
                    ),
        ),
        // The footer is the mission drawer's: the same named-action bar, so the
        // gestures read as one of the panel's actions. Resolve is the primary
        // only when the detail reports an unmerged entry; the fold lives in
        // More, with the reason written next to it.
        h('div', { className: 'missions-drawer-foot' },
          note ? h('p', { className: 'missions-drawer-note' }, note) : null,
          h('div', { className: 'missions-drawer-actions', role: 'toolbar', 'aria-label': 'Repository actions' },
            // The conflict is the drawer's one primary: a working tree with an
            // unmerged entry is the state that asks for a gesture.
            h('button', {
              type: 'button',
              className: conflict ? 'missions-action missions-action--primary' : 'missions-action',
              onClick: openConflictSession,
              'aria-label': 'Resolve conflicts',
              title: conflict ? 'Resolve conflicts — the working tree has unmerged entries' : 'Resolve conflicts',
            }, 'Resolve conflicts'),
            // The fold is rare and destructive to the history: it lives in More,
            // where its name and its blocker are both written.
            h('div', { className: 'missions-more' },
              h('button', {
                type: 'button',
                className: 'missions-action',
                onClick: () => setMoreOpen(!moreOpen),
                'aria-haspopup': 'menu',
                'aria-expanded': moreOpen ? 'true' : 'false',
              }, 'More'),
              moreOpen
                ? h('div', { className: 'missions-menu', role: 'menu', 'aria-label': 'More repository actions' },
                    h('button', {
                      type: 'button',
                      role: 'menuitem',
                      className: 'missions-menu-item',
                      disabled: squashBlocker !== null,
                      onClick: () => {
                        setMoreOpen(false)
                        openSquashSession()
                      },
                    },
                      h('span', { className: 'missions-menu-label' }, squashLabel),
                      h('span', { className: 'missions-menu-desc' }, squashBlocker ?? 'Fold the mission branch into one commit in this checkout.'),
                    ),
                  )
                : null,
            ),
          ),
        ),
      )
    }

    /**
     * One branch's history: the selector, the page of commits, and the total
     * the page belongs to. The total is the branch's, not the page's: it says
     * what "Show more" is walking through, and when it is done.
     *
     * A read that failed is a banner, like the tree's: the error is tested
     * before the missing data, or a first read in trouble would wait forever
     * on "Reading branches…" instead of saying what went wrong.
     */
    function RepositoryHistory({ history, theme, onBranch, onMore }) {
      const data = history.data
      const commits = Array.isArray(data?.commits) ? data.commits : []
      const branches = Array.isArray(data?.branches) ? data.branches : []
      const total = historyLabel(data ?? {})
      const emptyLabel = data || history.error ? 'No local branch' : 'Reading branches…'
      return h('section', { className: 'missions-history', 'aria-label': 'Branch history' },
        h('div', { className: 'missions-history-bar' },
          h('select', {
            className: 'missions-history-branch',
            'aria-label': 'Branch',
            value: data?.branch ?? '',
            disabled: branches.length === 0,
            onChange: (event) => onBranch(event.target.value),
          },
            branches.length === 0
              ? h('option', { value: '' }, emptyLabel)
              : branches.map((branch) => h('option', { key: branch, value: branch }, branch)),
          ),
          total ? h('span', { className: 'missions-history-total' }, total) : null,
        ),
        !data && !history.error
          ? h(PanelLoader, { theme })
          : history.error
            ? h('div', { className: 'missions-repos-error', role: 'alert' }, history.error)
            : history.loading && !history.more
              ? h(PanelLoader, { theme })
              : commits.length === 0
                ? h('p', { className: 'missions-drawer-note' }, 'No commit on this branch.')
                : h('ul', { className: 'missions-history-lines' },
                  commits.map((commit, index) => h('li', { className: 'missions-history-commit', key: `${commit.sha}-${index}` },
                    h('span', { className: 'missions-history-hash' }, commit.sha),
                    h('span', { className: 'missions-history-age' }, relativeAge(commit.date)),
                    h('span', { className: 'missions-history-subject', title: commit.subject }, commit.subject),
                  )),
                ),
        data?.hasMore && !history.loading
          ? h('button', {
              type: 'button',
              className: 'missions-btn missions-history-more',
              onClick: onMore,
              disabled: history.more,
            }, history.more ? 'Loading…' : 'Show more')
          : null,
      )
    }

    /**
     * The tally, read as a report.
     *
     * Every number here comes from the local file: the view never writes it —
     * the gestures already did. Each verdict is printed with the count it was
     * read from, because a recommendation without its number is an order.
     */
    function UsageView({ usage = null, loading = false, error = null, onRefresh = () => {}, theme = 'default' }) {
      const report = usageReport(usage, Date.now())
      const since = report.startedAt ? relativeAge(report.startedAt) : null
      const windowLabel = since
        ? `${report.days} day${report.days === 1 ? '' : 's'} · since ${since}`
        : 'nothing counted yet'
      // The gate is said in numbers, not in warnings: a reader can see how far
      // the tally is from being allowed to judge anything.
      const gateLine = report.gate.open
        ? null
        : `No verdict yet: the tally needs ${USAGE_GATE_DAYS} days and ${USAGE_GATE_EVENTS} gestures, it has ${report.gate.days} and ${report.gate.events}.`
      // A verdict is a pill plus its sentence: the tooltip carries the reasoning,
      // so 'Remove' never reads as a delete button.
      const verdictOf = (entry) => h('span', {
        className: `missions-usage-verdict missions-usage-verdict--${entry.verdict}`,
        title: `${entry.reason ?? ''} ${USAGE_VERDICTS[entry.verdict]?.note ?? ''}`.trim(),
      }, USAGE_VERDICTS[entry.verdict]?.label ?? entry.verdict)
      const detailsOf = (entry) => (entry.details ?? []).length === 0
        ? null
        : h('span', { className: 'missions-usage-values' },
            entry.details.slice(0, 5).map((detail) => h('span', { className: 'missions-usage-value', key: detail.detail },
              detail.count > 1 ? `${detail.detail} ×${detail.count}` : detail.detail)),
          )
      const rowOf = (entry) => h('li', { className: 'missions-usage-row', key: entry.id },
        h('span', { className: 'missions-usage-label' }, entry.label),
        h('span', { className: 'missions-usage-count' }, String(entry.count)),
        h('span', { className: 'missions-usage-when' }, entry.lastUsed ? relativeAge(entry.lastUsed) : '—'),
        verdictOf(entry),
        detailsOf(entry),
      )

      const failed = error
        ? h('div', { className: 'missions-errors', role: 'alert' },
            h('div', { className: 'missions-error' }, h('b', null, 'usage'), h('span', null, error)),
          )
        : null
      // A broken file is not an empty one: the tab says so rather than pretend
      // the panel has never been used.
      const broken = usage && usage.broken === true
        ? h('div', { className: 'missions-errors', role: 'alert' },
            h('div', { className: 'missions-error' },
              h('b', null, 'usage.json'),
              h('span', null, 'could not be read — the tally starts over from the next gesture.'),
            ),
          )
        : null

      let body
      if (!usage && loading) body = h(PanelLoader, { theme })
      else if (!usage) body = failed ?? h('div', { className: 'missions-usage-empty' },
        h('p', null, 'No tally on this machine yet.'),
        h('p', { className: 'missions-usage-empty-hint' },
          'Use the panel — a tab, a drawer, a filter — and the gestures it counts will show up here.'),
      )
      else body = h(React.Fragment, null,
        report.top.length === 0 ? null : h('section', { className: 'missions-usage-section' },
          h('h3', { className: 'missions-usage-title' }, 'Most used'),
          h('ol', { className: 'missions-usage-top' },
            report.top.map((entry, index) => h('li', { className: 'missions-usage-top-item', key: entry.id },
              h('span', { className: 'missions-usage-rank' }, String(index + 1)),
              h('span', { className: 'missions-usage-label' }, entry.label),
              h('span', { className: 'missions-usage-count' }, String(entry.count)),
              verdictOf(entry),
            )),
          ),
        ),
        report.sections.map((section) => h('section', { className: 'missions-usage-section', key: section.title },
          h('h3', { className: 'missions-usage-title' }, section.title),
          h('ul', { className: 'missions-usage-rows' }, section.rows.map(rowOf)),
        )),
        report.idle.length === 0 ? null : h('section', { className: 'missions-usage-section missions-usage-section--idle' },
          h('h3', { className: 'missions-usage-title' }, `Never used (${report.idle.length})`),
          h('p', { className: 'missions-usage-note' }, report.idle.map((entry) => entry.label).join(' · ')),
        ),
        report.retired.length === 0 ? null : h('section', { className: 'missions-usage-section missions-usage-section--retired' },
          h('h3', { className: 'missions-usage-title' }, 'Retired'),
          h('p', { className: 'missions-usage-note' },
            'Counted by a previous build and no longer declared: their number is kept, and still counts in the total.'),
          h('ul', { className: 'missions-usage-rows' }, report.retired.map(rowOf)),
        ),
      )

      return h('div', { className: 'missions-usage' },
        h('div', { className: 'missions-usage-head' },
          h('span', { className: 'missions-usage-total' }, `${report.total} gesture${report.total === 1 ? '' : 's'} counted`),
          h('span', { className: 'missions-usage-window' }, windowLabel),
          h('button', { type: 'button', className: 'missions-btn', onClick: onRefresh, disabled: loading },
            loading ? 'Reading…' : 'Refresh'),
        ),
        h('p', { className: 'missions-usage-note' },
          'Local tally: this machine’s file, nothing leaves the panel.'),
        gateLine === null ? null : h('p', { className: 'missions-usage-note missions-usage-gate' }, gateLine),
        broken,
        failed && usage ? failed : null,
        body,
      )
    }

    /**
     * The Usage tab's one read.
     *
     * The file is small and local, so the tab asks for it when it opens and
     * when Refresh is clicked — no timer, no cache: a panel that counted a
     * gesture a second ago should show that gesture when it is looked at.
     */
    function UsageTab({ theme }) {
      const [state, setState] = React.useState({ loading: true, usage: null, error: null })
      const load = React.useCallback(() => {
        setState((previous) => ({ ...previous, loading: true }))
        return readRoute(USAGE_URL)
          .then((data) => setState({ loading: false, usage: data, error: null }))
          .catch((cause) => setState({ loading: false, usage: null, error: cause?.message ?? 'read failed' }))
      }, [])
      React.useEffect(() => { load() }, [load])
      return h(UsageView, {
        usage: state.usage,
        loading: state.loading,
        error: state.error,
        onRefresh: load,
        theme,
      })
    }

    /**
     * The tab drawings, per theme and per view id. No icon library ships here:
     * each entry is a list of SVG path data, so both bars share one table and a
     * theme adds a set instead of a second component. `default` is a geometric
     * set of strokes; `manga` redraws the same ids around Konoha motifs, heavier
     * so the strokes still read at 16 px.
     */
    const TAB_ICONS = {
      default: {
        dashboard: [
          'M2.6 2.6h4.4v4.4H2.6z', 'M9 2.6h4.4v4.4H9z',
          'M2.6 9h4.4v4.4H2.6z', 'M9 9h4.4v4.4H9z',
        ],
        missions: [
          'M3 4.2h1.6', 'M6.2 4.2H13', 'M3 8h1.6', 'M6.2 8H13', 'M3 11.8h1.6', 'M6.2 11.8H13',
        ],
        done: [
          'M8 2.4a5.6 5.6 0 1 0 0 11.2A5.6 5.6 0 1 0 8 2.4z',
          'M5.5 8.1l1.8 1.8 3.3-3.6',
        ],
        tasks: [
          'M2.8 3.6h2.4v2.4H2.8z', 'M7.1 4.8h6.1',
          'M2.8 9.8h2.4v2.4H2.8z', 'M7.1 11h6.1',
        ],
        repositories: [
          'M8 3.1C6.6 2.3 4.8 2.1 2.9 2.5v9.7c1.9-.4 3.7-.2 5.1.6 1.4-.8 3.2-1 5.1-.6V2.5C11.2 2.1 9.4 2.3 8 3.1z',
          'M8 3.1v10.2',
        ],
        settings: [
          'M8 5.9a2.1 2.1 0 1 0 0 4.2a2.1 2.1 0 1 0 0-4.2z',
          'M8 1.9v1.5', 'M8 12.6v1.5', 'M1.9 8h1.5', 'M12.6 8h1.5',
          'M3.7 3.7l1.1 1.1', 'M11.2 11.2l1.1 1.1', 'M12.3 3.7l-1.1 1.1', 'M4.8 11.2l-1.1 1.1',
        ],
        usage: ['M2.4 13.2h11.2', 'M3.6 13V9.4', 'M6.6 13V6.2', 'M9.6 13V8', 'M12.6 13V4.2'],
        workflows: [
          'M3.4 8h2.4', 'M10.2 8h2.4',
          'M5.8 5.6a2.4 2.4 0 1 0 0 4.8a2.4 2.4 0 1 0 0-4.8z',
          'M10.2 5.6a2.4 2.4 0 1 0 0 4.8a2.4 2.4 0 1 0 0-4.8z',
        ],
        playbook: [
          'M8 4.1C7.3 3.4 6.2 3 5 3H2.6v9.4H5c1.2 0 2.3.4 3 1.1',
          'M8 4.1c.7-.7 1.8-1.1 3-1.1h2.4v9.4H11c-1.2 0-2.3.4-3 1.1',
          'M8 4.1v9.4',
        ],
      },
      manga: {
        dashboard: [
          'M8 1.2 9.9 6.1 14.8 8 9.9 9.9 8 14.8 6.1 9.9 1.2 8 6.1 6.1Z',
          'M8 6.7a1.3 1.3 0 1 0 0 2.6a1.3 1.3 0 1 0 0-2.6z',
        ],
        missions: [
          'M4.6 2.6h6.8', 'M4.6 13.4h6.8', 'M3.2 4.6h9.6v6.8H3.2z',
          'M5.4 7.4h5.2', 'M5.4 9.2h3.2',
        ],
        done: [
          'M8 2.1a5.9 5.9 0 1 0 0 11.8A5.9 5.9 0 1 0 8 2.1z',
          'M4.9 7.7l2 2.1 4.2-4.5',
        ],
        tasks: [
          'M3.4 3.1c1.5-.8 3.1-.8 4.6 0 1.5.8 3.1.8 4.6 0v9.8c-1.5.8-3.1.8-4.6 0-1.5-.8-3.1-.8-4.6 0z',
          'M8 3.1v9.8', 'M5.5 6.2h1.4', 'M9.2 6.2h1.4', 'M5.5 8.9h1.4', 'M9.2 8.9h1.4',
        ],
        repositories: [
          'M2.6 3.9h10.8', 'M2.6 12.1h10.8', 'M4.1 3.9v8.2', 'M11.9 3.9v8.2',
          'M6.3 6.2h3.4', 'M6.3 9.8h3.4',
        ],
        settings: [
          'M8 2.3a5.7 5.7 0 1 0 0 11.4A5.7 5.7 0 1 0 8 2.3z',
          'M8 4.7v6.6', 'M4.7 8h6.6',
        ],
        usage: [
          'M1.7 8s2.5-3.9 6.3-3.9S14.3 8 14.3 8s-2.5 3.9-6.3 3.9S1.7 8 1.7 8z',
          'M8 6.1a1.9 1.9 0 1 0 0 3.8a1.9 1.9 0 1 0 0-3.8z',
        ],
        workflows: ['M4.2 12.2V6.6a2.6 2.6 0 0 1 2.6-2.6h4.8', 'M11.6 4l-2.1-1.9', 'M11.6 4l-2.1 1.9'],
        playbook: [
          'M2.9 4.2 8 2.7l5.1 1.5v7.2L8 13l-5.1-1.6z',
          'M8 2.7v10.3', 'M4.6 6.4l1.7.5', 'M11.4 6.4l-1.7.5',
        ],
      },
    }

    /**
     * One view's drawing at 16 px, decorative: the label is the button's name.
     * `theme` comes from the panel's state, never from the document, so a theme
     * switch redraws the icon without remounting the bar. An unknown id falls
     * back to the theme's own set, then to the resting theme's.
     */
    function TabIcon({ theme, id }) {
      const paths = TAB_ICONS[theme]?.[id] ?? TAB_ICONS.default[id] ?? []
      return h('svg', {
        className: `missions-tab-icon missions-tab-icon-${id}`,
        viewBox: '0 0 16 16',
        width: 16,
        height: 16,
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: theme === 'manga' ? 1.7 : 1.3,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
        focusable: 'false',
      }, paths.map((d, index) => h('path', { key: index, d })))
    }

    /**
     * Settings: a vertical list of the views that read nothing tracked, then
     * the section itself. `view` is the section the parent keeps, not a state
     * here: the two bars share one session value, and a remount must reopen the
     * same section. The section's view arrives as `children`, so the panel
     * stays the one that decides which view is mounted.
     */
    function SettingsView({ theme, view, onChange, children }) {
      const active = SETTINGS_VIEWS.find((entry) => entry.id === view) ?? SETTINGS_VIEWS[0]
      return h('div', { className: 'missions-settings' },
        h('div', {
          className: 'missions-settings-nav',
          role: 'tablist',
          'aria-orientation': 'vertical',
          'aria-label': 'Settings views',
        },
          SETTINGS_VIEWS.map((entry) => h('button', {
            key: entry.id,
            type: 'button',
            role: 'tab',
            className: 'missions-settings-tab',
            'aria-selected': active.id === entry.id ? 'true' : 'false',
            'aria-controls': `missions-settings-panel-${entry.id}`,
            id: `missions-settings-tab-${entry.id}`,
            onClick: () => onChange(entry.id),
          },
            h(TabIcon, { key: 'icon', theme, id: entry.id }),
            entry.label,
          )),
        ),
        h('section', {
          key: active.id,
          className: 'missions-settings-panel',
          role: 'tabpanel',
          id: `missions-settings-panel-${active.id}`,
          'aria-labelledby': `missions-settings-tab-${active.id}`,
          'data-section': active.id,
        },
          children,
        ),
      )
    }

    const EMPTY_TASK_FORM = { id: null, title: '', description: '', priority: DEFAULT_TASK_PRIORITY, due: '' }

    const TASK_SEARCH_LABEL = 'Tasks search'

    function taskRowDomId(id) {
      return `missions-task-row-${id}`
    }

    function taskFromForm(form) {
      return { id: form.id, title: form.title, description: form.description, priority: form.priority, due: form.due }
    }

    function taskFormOf(task) {
      return {
        id: task.id,
        title: task.title,
        description: task.description ?? '',
        priority: task.priority ?? DEFAULT_TASK_PRIORITY,
        due: task.due ?? '',
      }
    }

    /** The tasks still open in a list: the number the tab's badge publishes. */
    function openTaskCount(tasks) {
      return (Array.isArray(tasks) ? tasks : []).filter((task) => !task.done).length
    }

    function TaskDrawerHead({ label, title, busy, onClose }) {
      return h('div', { className: 'missions-drawer-head' },
        h('div', null,
          h('div', { className: 'missions-drawer-key' }, label),
          h('h2', { className: 'missions-drawer-title' }, title),
        ),
        h('button', {
          type: 'button',
          className: 'missions-drawer-close',
          onClick: onClose,
          'aria-label': 'Close',
          disabled: busy,
        }, '×'),
      )
    }

    function TaskFormFields({ form, onForm, busy }) {
      return h(React.Fragment, null,
        h('input', {
          type: 'text',
          className: 'missions-tasks-input missions-tasks-input--title',
          'aria-label': 'Title',
          placeholder: 'Title',
          value: form.title,
          disabled: busy,
          onChange: (event) => onForm({ ...form, title: event.target.value }),
        }),
        h('select', {
          className: 'missions-tasks-select',
          'aria-label': 'Priority',
          value: form.priority,
          disabled: busy,
          onChange: (event) => onForm({ ...form, priority: event.target.value }),
        },
          Object.keys(PRIORITY_LABELS).map((priority) => h('option', { key: priority, value: priority }, PRIORITY_LABELS[priority])),
        ),
        h('input', {
          type: 'date',
          className: 'missions-tasks-input missions-tasks-input--due',
          'aria-label': 'Due date',
          value: form.due,
          disabled: busy,
          onChange: (event) => onForm({ ...form, due: event.target.value }),
        }),
        h('textarea', {
          className: 'missions-tasks-input missions-tasks-input--description',
          'aria-label': 'Description',
          placeholder: 'Description (optional)',
          rows: 2,
          value: form.description,
          disabled: busy,
          onChange: (event) => onForm({ ...form, description: event.target.value }),
        }),
      )
    }

    function TasksView({ theme, services, workspaceId, workspaceRoot, onCount }) {
      const [view, setView] = React.useState({ loading: true, tasks: [], errors: [] })
      const [query, setQuery] = React.useState('')
      const [selectedId, setSelectedId] = React.useState(null)
      const [creating, setCreating] = React.useState(false)
      const [form, setForm] = React.useState(EMPTY_TASK_FORM)
      const [editing, setEditing] = React.useState(false)
      const [busy, setBusy] = React.useState(false)
      const [message, setMessage] = React.useState(null)
      const [cursor, setCursor] = React.useState(null)
      const field = React.useRef(null)

      React.useEffect(() => {
        let alive = true
        fetch(TASKS_URL, { headers: { accept: 'application/json' } })
          .then(async (response) => {
            const data = await response.json().catch(() => ({}))
            if (!response.ok) {
              throw new Error(data?.error ?? `read failed (${response.status})`)
            }
            return data
          })
          .then((data) => {
            if (!alive) {
              return
            }
            setView({
              loading: false,
              tasks: Array.isArray(data?.tasks) ? data.tasks : [],
              errors: Array.isArray(data?.errors) ? data.errors : [],
            })
          })
          .catch((error) => {
            if (!alive) {
              return
            }
            setView({ loading: false, tasks: [], errors: [{ project: 'tasks', message: error?.message ?? 'read failed' }] })
          })
        return () => { alive = false }
      }, [])

      // The field is reachable from anywhere in the panel: one tab is mounted
      // at a time, and the listener goes with the view.
      React.useEffect(() => {
        if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') {
          return undefined
        }
        const onShortcut = (event) => {
          if (!(event.metaKey || event.ctrlKey) || String(event.key).toLowerCase() !== 'k') {
            return
          }
          event.preventDefault()
          field.current?.focus()
        }
        document.addEventListener('keydown', onShortcut)
        return () => document.removeEventListener('keydown', onShortcut)
      }, [])

      // A write's answer carries the whole list: the list, and the badge it
      // feeds, follow that list — no second round-trip to count the open tasks.
      const write = (payload) => {
        setBusy(true)
        setMessage(null)
        return fetch(TASKS_URL, {
          method: 'POST',
          headers: { accept: 'application/json', 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        })
          .then(async (response) => {
            const data = await response.json().catch(() => ({}))
            if (!response.ok) {
              throw new Error(data?.error ?? `write failed (${response.status})`)
            }
            return data
          })
          .then((data) => {
            const tasks = Array.isArray(data?.tasks) ? data.tasks : []
            setView({ loading: false, tasks, errors: Array.isArray(data?.errors) ? data.errors : [] })
            if (typeof onCount === 'function') {
              onCount(openTaskCount(tasks))
            }
            return data
          })
          .finally(() => setBusy(false))
      }

      const submit = () => {
        if (busy) {
          return
        }
        const wasCreating = creating
        const payload = wasCreating
          ? { action: 'create', ...taskFromForm(form) }
          : { action: 'update', ...taskFromForm(form) }
        write(payload)
          .then((data) => {
            const saved = data?.task ?? null
            setForm(EMPTY_TASK_FORM)
            setEditing(false)
            setCreating(false)
            if (saved !== null) {
              setSelectedId(saved.id)
              setCursor(saved.id)
            }
            setMessage({
              kind: 'status',
              text: wasCreating ? `Added “${saved?.title ?? form.title}”.` : `Saved “${saved?.title ?? form.title}”.`,
            })
          })
          .catch((error) => setMessage({ kind: 'error', text: error?.message ?? 'write failed' }))
      }

      const toggle = (task) => {
        if (busy) {
          return
        }
        write({ action: 'toggle', id: task.id, done: !task.done })
          .catch((error) => setMessage({ kind: 'error', text: error?.message ?? 'write failed' }))
      }

      const remove = (task) => {
        if (busy) {
          return
        }
        write({ action: 'delete', id: task.id })
          .then(() => {
            if (selectedId === task.id) {
              setSelectedId(null)
              setForm(EMPTY_TASK_FORM)
              setEditing(false)
              setCreating(false)
            }
            if (cursor === task.id) {
              setCursor(null)
            }
            setMessage({ kind: 'status', text: `Deleted “${task.title}”.` })
          })
          .catch((error) => setMessage({ kind: 'error', text: error?.message ?? 'write failed' }))
      }

      const edit = (task) => {
        setSelectedId(task.id)
        setForm(taskFormOf(task))
        setEditing(true)
        setCreating(false)
        setMessage(null)
      }

      const cancel = () => {
        setForm(EMPTY_TASK_FORM)
        setEditing(false)
        setCreating(false)
        setMessage(null)
      }

      const startCreate = () => {
        if (busy) {
          return
        }
        setCreating(true)
        setEditing(false)
        setSelectedId(null)
        setForm(EMPTY_TASK_FORM)
        setMessage(null)
        setCursor(null)
      }

      const openTask = (task) => {
        setSelectedId(task.id)
        setCursor(task.id)
        setCreating(false)
        setEditing(false)
        setForm(EMPTY_TASK_FORM)
        setMessage(null)
      }

      const close = () => {
        setSelectedId(null)
        setCreating(false)
        setEditing(false)
        setForm(EMPTY_TASK_FORM)
        setMessage(null)
      }

      // A session opens in the panel's workspace, named after the task, with
      // the task as its draft: nothing is sent, and the store is not touched.
      // Opening the session closes the panel, so a success has nothing to say;
      // only a refused gesture keeps a line here. Without a resolved workspace
      // the button stays disarmed and the drawer says why.
      const canOpenSession = Boolean(workspaceRoot)

      const openSession = (task) => {
        if (busy || !canOpenSession) {
          return
        }
        setBusy(true)
        setMessage(null)
        openMissionSession(services, taskSessionPrompt(task), workspaceId, workspaceRoot, task.title)
          .then(({ prefilledBy, openedBy, uiError }) => {
            if (uiError) {
              setMessage({ kind: 'error', text: `Session not opened: ${uiError}` })
            } else if (!openedBy && !prefilledBy) {
              setMessage({ kind: 'status', text: 'Session created — pick it in the sidebar.' })
            }
          })
          .catch((error) => setMessage({ kind: 'error', text: `Session not opened: ${error?.message ?? error}` }))
          .finally(() => setBusy(false))
      }

      const filtered = filterTasks(view.tasks, query)
      const selected = selectedId === null ? null : view.tasks.find((task) => task.id === selectedId) ?? null
      const current = cursor === null ? null : filtered.find((task) => task.id === cursor) ?? null
      const drawerOpen = selected !== null || creating
      const failure = message?.kind === 'error' ? message.text : null
      const status = message?.kind === 'status' ? message.text : null

      const move = (delta) => {
        if (filtered.length === 0) {
          return
        }
        const at = current === null ? -1 : filtered.indexOf(current)
        const next = at < 0
          ? (delta > 0 ? 0 : filtered.length - 1)
          : Math.max(0, Math.min(filtered.length - 1, at + delta))
        setCursor(filtered[next].id)
      }

      // Highlighting and opening are two gestures: the arrows move the cursor,
      // a click or Enter asks for the task the row names.
      const activate = (task) => {
        setCursor(task.id)
        openTask(task)
      }

      // Escape closes the open drawer first; the query is the next one's
      // business, like the missions outline.
      const onListKeyDown = (event) => {
        if (event.key === 'ArrowDown') {
          event.preventDefault()
          move(1)
        } else if (event.key === 'ArrowUp') {
          event.preventDefault()
          move(-1)
        } else if (event.key === 'Enter') {
          if (current !== null) {
            event.preventDefault()
            activate(current)
          }
        } else if (event.key === 'Escape') {
          if (drawerOpen) {
            event.preventDefault()
            close()
            return
          }
          if (String(query) !== '') {
            event.preventDefault()
            setQuery('')
          }
        }
      }

      const onDrawerKeyDown = (event) => {
        if (event.key === 'Escape') {
          event.preventDefault()
          close()
        }
      }

      const errorNote = failure === null
        ? null
        : h('p', { className: 'missions-drawer-note missions-drawer-note--error', role: 'alert' }, failure)

      const listColumn = h('div', {
        className: 'missions-body missions-tasks',
        role: 'tabpanel',
        id: 'missions-view-tasks',
        'aria-labelledby': 'missions-tab-tasks',
        onKeyDown: onListKeyDown,
      },
        h('div', { className: 'missions-tasks-toolbar' },
          h('div', { className: 'missions-wb-field' },
            h('span', { className: 'missions-wb-kbd', 'aria-hidden': 'true' }, '⌘K'),
            h('input', {
              ref: field,
              type: 'search',
              className: 'missions-wb-input',
              value: query,
              placeholder: 'Search a reference, a title, a description…',
              spellCheck: false,
              autoComplete: 'off',
              'aria-label': TASK_SEARCH_LABEL,
              'aria-describedby': 'missions-tasks-count',
              'aria-controls': 'missions-tasks-outline',
              'aria-activedescendant': current === null ? undefined : taskRowDomId(current.id),
              onChange: (event) => {
                const next = event.target.value
                const matches = filterTasks(view.tasks, next)
                setQuery(next)
                setCursor(String(next).trim() === '' ? null : matches[0]?.id ?? null)
              },
            }),
            h('span', {
              className: 'missions-wb-count',
              id: 'missions-tasks-count',
              'aria-live': 'polite',
              'data-query': String(query) === '' ? 'false' : 'true',
            }, `${filtered.length} of ${view.tasks.length}`),
          ),
          h('button', {
            type: 'button',
            className: 'missions-btn missions-tasks-new',
            onClick: startCreate,
            disabled: busy,
          }, 'New task'),
        ),
        status === null ? null : h('p', { className: 'missions-tasks-status', role: 'status' }, status),
        view.errors.length === 0
          ? null
          : h('div', { className: 'missions-tasks-errors', role: 'alert' },
              view.errors.map((entry, index) => h('p', {
                className: 'missions-tasks-error',
                key: `${entry?.project ?? 'tasks'}-${index}`,
              }, entry?.message ?? String(entry))),
            ),
        view.loading
          ? h(PanelLoader, { theme })
          : filtered.length === 0
            ? view.tasks.length === 0
              ? h('div', { className: 'missions-tasks-empty' },
                  h('p', null, view.errors.length === 0 ? 'No task yet.' : 'No readable task.'),
                  h('p', { className: 'missions-tasks-empty-hint' },
                    view.errors.length === 0
                      ? 'Create one with New task: a title, and, if you like, a description, a priority and a due date.'
                      : 'The store could not be fully read; fix tasks.yml and reopen the tab.',
                  ),
                )
              : h('p', { className: 'missions-wb-empty' }, 'No task matches this search.')
            : h('ul', { className: 'missions-tasks-list', id: 'missions-tasks-outline', 'aria-label': 'Tasks' },
                filtered.map((task) => h('li', {
                  key: task.id,
                  className: `missions-task${task.done ? ' missions-task--done' : ''}`,
                  'data-task': task.id,
                },
                  h('button', {
                    type: 'button',
                    id: taskRowDomId(task.id),
                    className: 'missions-task-row',
                    'aria-selected': cursor === task.id ? 'true' : 'false',
                    'data-task': task.id,
                    'data-open': selectedId === task.id ? 'true' : 'false',
                    onClick: () => activate(task),
                  },
                    h('span', { className: 'missions-task-ref' }, taskRef(task)),
                    h('span', { className: 'missions-task-title' }, task.title),
                  ),
                )),
              ),
      )

      const emptyDrawer = h('aside', {
        className: 'missions-drawer missions-drawer--empty',
        role: 'complementary',
        'aria-label': 'Task details',
      },
        h('p', { className: 'missions-drawer-hint' }, 'Select a task to see its details and act on it.'),
      )

      const createDrawer = h('aside', {
        className: 'missions-drawer',
        role: 'complementary',
        'aria-label': 'Task details',
        onKeyDown: onDrawerKeyDown,
      },
        h(TaskDrawerHead, { label: 'New task', title: 'Create a task', busy, onClose: cancel }),
        h('form', {
          className: 'missions-tasks-form',
          onSubmit: (event) => {
            event.preventDefault()
            submit()
          },
        },
          h(TaskFormFields, { form, onForm: setForm, busy }),
          h('div', { className: 'missions-drawer-foot' },
            h('div', { className: 'missions-drawer-actions' },
              h('button', { type: 'submit', className: 'missions-btn missions-tasks-submit', disabled: busy }, 'Add'),
              h('button', { type: 'button', className: 'missions-btn missions-tasks-cancel', onClick: cancel, disabled: busy }, 'Cancel'),
            ),
          ),
          errorNote,
        ),
      )

      const editDrawer = selected === null ? null : h('aside', {
        className: 'missions-drawer',
        role: 'complementary',
        'aria-label': 'Task details',
        onKeyDown: onDrawerKeyDown,
      },
        h(TaskDrawerHead, { label: taskRef(selected), title: 'Edit the task', busy, onClose: cancel }),
        h('form', {
          className: 'missions-tasks-form',
          onSubmit: (event) => {
            event.preventDefault()
            submit()
          },
        },
          h(TaskFormFields, { form, onForm: setForm, busy }),
          h('div', { className: 'missions-drawer-foot' },
            h('div', { className: 'missions-drawer-actions' },
              h('button', { type: 'submit', className: 'missions-btn missions-tasks-submit', disabled: busy }, 'Save'),
              h('button', { type: 'button', className: 'missions-btn missions-tasks-cancel', onClick: cancel, disabled: busy }, 'Cancel'),
            ),
          ),
          errorNote,
        ),
      )

      const detailDrawer = selected === null ? null : h('aside', {
        className: 'missions-drawer',
        role: 'complementary',
        'aria-label': 'Task details',
        onKeyDown: onDrawerKeyDown,
      },
        h(TaskDrawerHead, { label: taskRef(selected), title: selected.title, busy, onClose: close }),
        h('div', { className: 'missions-drawer-panel' },
          h('dl', { className: 'missions-props' },
            h('dt', null, 'Priority'),
            h('dd', null, PRIORITY_LABELS[selected.priority] ?? selected.priority ?? 'None'),
            h('dt', null, 'Due'),
            h('dd', null, selected.due ?? 'None'),
            h('dt', null, 'State'),
            h('dd', null, selected.done ? 'Done' : 'Open'),
          ),
          h('section', { className: 'missions-drawer-section' },
            h('h3', { className: 'missions-drawer-section-title' }, 'Description'),
            h('p', { className: 'missions-task-detail-text' },
              typeof selected.description === 'string' && selected.description !== ''
                ? selected.description
                : 'No description.',
            ),
          ),
          errorNote,
        ),
        h('div', { className: 'missions-drawer-foot' },
          h('div', { className: 'missions-drawer-actions' },
            h('button', {
              type: 'button',
              className: 'missions-action missions-action--primary',
              onClick: () => toggle(selected),
              disabled: busy,
            }, selected.done ? 'Reopen' : 'Done'),
            h('button', {
              type: 'button',
              className: 'missions-action',
              onClick: () => edit(selected),
              disabled: busy,
            }, 'Edit'),
            h('button', {
              type: 'button',
              className: 'missions-action missions-action--danger',
              onClick: () => remove(selected),
              disabled: busy,
            }, 'Delete'),
            h('button', {
              type: 'button',
              className: 'missions-action',
              onClick: () => openSession(selected),
              disabled: busy || !canOpenSession,
              title: canOpenSession ? undefined : 'The workspace is not resolved yet.',
            }, 'New session'),
          ),
          canOpenSession
            ? null
            : h('p', { className: 'missions-drawer-note' }, 'New session is unavailable until the panel resolves its workspace.'),
        ),
      )

      const drawer = creating
        ? createDrawer
        : editing && selected !== null
          ? editDrawer
          : selected !== null
            ? detailDrawer
            : emptyDrawer

      return h(React.Fragment, null, listColumn, drawer)
    }

    function MissionsPanel({ services }) {
      // The bar comes back from the session: the panel is remounted on every
      // view switch, and a reload must not lose the search or the filters.
      // Nothing outlives the app: session storage dies with the window.
      const [restored] = React.useState(() => filterBarState(readFilterSnapshot(filterStorage())))
      const [view, setView] = React.useState({ loading: true, count: null, missions: [], errors: [], workspaceId: null, workspaceRoot: null })
      // The open view is remembered the same way, and opens on the dashboard:
      // the panel lands on what waits, not on the list. `usage` and `workflows`
      // were tabs of their own: a session stored on one of them reopens that
      // Settings section instead of falling back to the dashboard. One read for
      // both parts of the view: the tab, and the section under Settings.
      const initialView = React.useRef(null)
      if (initialView.current === null) initialView.current = readStoredView(filterStorage(), TAB_IDS, SETTINGS_IDS)
      const [tab, setTab] = React.useState(() => initialView.current.tab)
      const [query, setQuery] = React.useState(restored.query)
      const [filters, setFilters] = React.useState(restored.filters)
      const [selected, setSelected] = React.useState(null)
      const [theme, setTheme] = React.useState(readTheme)
      // The repository whose drawer is open, and only while the repositories
      // tab is the open one: the tab switch below clears it.
      const [repository, setRepository] = React.useState(null)
      // Done is a view of its own: its own bar, its own rows, its own failures,
      // and the count its badge carries. These states come after the open
      // list's so the order above — and the session each state restores — does
      // not move.
      const [doneRestored] = React.useState(() => filterBarState(readFilterSnapshot(filterStorage(), DONE_FILTERS_KEY, { allowDone: true }), { allowDone: true }))
      const [doneView, setDoneView] = React.useState({ loading: true, missions: [], errors: [], workspaceId: null, workspaceRoot: null, count: null })
      const [doneQuery, setDoneQuery] = React.useState(doneRestored.query)
      // The status of Done is not a choice: the view is closed work, and its bar
      // fixes the value instead of offering the other states.
      const [doneFilters, setDoneFilters] = React.useState({ ...doneRestored.filters, state: ['done'] })
      // How many repositories the root holds, for the tab badge: null until the
      // first read, so the tab shows no number it cannot prove.
      const [repositoryCount, setRepositoryCount] = React.useState(null)
      // The section open under Settings, restored from the same session value:
      // the stored id is the section while Settings is open. Last in the order
      // so the states above keep the session slot `missions.tab` restores.
      const [settingsView, setSettingsView] = React.useState(() => initialView.current.settingsView)
      // The dashboard's digest of the root: its own read, kept apart from the
      // Repositories tab's scan. The tab pays a live scan when it opens; the
      // digest reads the host's five-minute memory instead, so it is the only
      // read a minute of ticks can afford.
      const [summaryView, setSummaryView] = React.useState({ loading: true, data: null, error: null })
      // The outline's checklist index: one read per opening of the Missions or
      // Done tab, keyed by mission. Last in the order, so the states above keep
      // the session slot they restore. A failed read leaves `null` — the tree
      // then says the index is not there instead of claiming an empty checklist.
      const [checklistIndex, setChecklistIndex] = React.useState(null)

      // The creation drawer, beside the fiche and never with it: the tab opens
      // one or the other, and a tab switch closes what it cannot own.
      const [creating, setCreating] = React.useState(false)

      // The panel's one tooltip. `data-tip` names the gesture on the element
      // that receives the pointer or the focus — the button itself, or its
      // wrapper when the button can be disabled. The layer lives at the root,
      // so no drawer's scroll and no list's scroll can clip it.
      const [tip, setTip] = React.useState(null)
      // The Tasks badge's number: null until the count route answers, so the
      // tab draws the loader rather than a zero nobody proved. Last in the
      // state order, so the states above keep the session slots they restore.
      const [taskCount, setTaskCount] = React.useState(null)
      // The queue's reading state: its segment and its epic filter. They live
      // in the panel so the dashboard stays a pure render, and they come last,
      // like `taskCount`, so the session slots above never move.
      const [dashboardSegment, setDashboardSegment] = React.useState('needs')
      const [dashboardEpic, setDashboardEpic] = React.useState(null)
      const [dashboardNote, setDashboardNote] = React.useState(null)
      const [pinningKey, setPinningKey] = React.useState(null)
      const tipAnchor = React.useRef(null)
      const tipWait = React.useRef(null)
      const panelBox = React.useRef(null)
      const tipBox = React.useRef(null)

      const dropTip = React.useCallback(() => {
        if (tipWait.current !== null) {
          clearTimeout(tipWait.current)
          tipWait.current = null
        }
        tipAnchor.current = null
        setTip(null)
      }, [])

      // The trigger of an event: the nearest element carrying a name. A
      // wrapper carries it for a button that a blocker disables, because a
      // disabled control receives no pointer event at all.
      const tipTriggerOf = (target) => (target && typeof target.closest === 'function' ? target.closest('[data-tip]') : null)

      const openTip = React.useCallback((trigger) => {
        // A hover that waited out its delay, or a focus, can arrive after the
        // gesture left the panel: a detached trigger has no box to place.
        if (trigger === null || trigger.isConnected === false) return
        const box = trigger.getBoundingClientRect()
        tipAnchor.current = trigger
        setTip({
          text: trigger.getAttribute('data-tip') ?? '',
          trigger: { top: box.top, left: box.left, width: box.width, height: box.height },
          placed: false,
        })
      }, [])

      const onTipOver = (event) => {
        const trigger = tipTriggerOf(event.target)
        if (trigger === null) {
          dropTip()
          return
        }
        if (trigger === tipAnchor.current) return
        if (tipWait.current !== null) clearTimeout(tipWait.current)
        tipWait.current = setTimeout(() => {
          tipWait.current = null
          openTip(trigger)
        }, TIP_DELAY)
      }

      // The pointer and the focus leave the same way: the bubble closes at
      // once, unless the focus or the pointer moved inside the trigger.
      const onTipLeave = (event) => {
        const trigger = tipTriggerOf(event.target)
        if (trigger === null) return
        const next = event.relatedTarget
        if (next && typeof trigger.contains === 'function' && trigger.contains(next)) return
        dropTip()
      }

      const onTipFocus = (event) => {
        const trigger = tipTriggerOf(event.target)
        if (trigger === null) return
        // A click also gives the focus: only a keyboard focus deserves the
        // bubble, the way the native title behaves. The focused node is the
        // button, not the anchor span that carries `data-tip` on a disabled
        // gesture — a span never matches `:focus-visible`.
        const focused = event.target
        if (focused && typeof focused.matches === 'function' && !focused.matches(':focus-visible')) return
        if (tipWait.current !== null) {
          clearTimeout(tipWait.current)
          tipWait.current = null
        }
        openTip(trigger)
      }

      // The pointer leaves the trigger the moment a click fires: the gesture
      // may take the panel elsewhere, or take the trigger away with it, so the
      // bubble closes before the handler runs.
      const onTipDown = () => {
        dropTip()
      }

      // `Escape` closes the bubble without moving the focus: the layer never
      // takes it, so the key arrives on the document.
      React.useEffect(() => {
        const onKey = (event) => {
          if (event.key === 'Escape') dropTip()
        }
        document.addEventListener('keydown', onKey)
        return () => {
          document.removeEventListener('keydown', onKey)
        }
      }, [dropTip])

      // A hover waiting out its delay must not open a bubble for a panel that
      // is gone.
      React.useEffect(() => () => {
        if (tipWait.current !== null) clearTimeout(tipWait.current)
      }, [])

      // The layer measures itself once its text is in the DOM: its box depends
      // on the sentence, which the panel cannot know before rendering it.
      React.useEffect(() => {
        if (tip === null || tip.placed) return
        const panel = panelBox.current
        const layer = tipBox.current
        if (panel === null || layer === null) return
        const placed = placeTooltip(tip.trigger, panel.getBoundingClientRect(), layer.getBoundingClientRect(), TIP_GAP)
        setTip({ text: tip.text, trigger: tip.trigger, placed: true, ...placed })
      }, [tip])

      // The view's declared perimeter: a tab carries its own source, Settings
      // reads whatever its open section reads — so the banner and the tick
      // never lie about what the panel touches under Settings.
      const settingsSection = SETTINGS_VIEWS.find((entry) => entry.id === settingsView) ?? SETTINGS_VIEWS[0]
      const tabSource = tab === 'settings' ? settingsSection.source : TABS.find((entry) => entry.id === tab)?.source ?? 'tracker'
      const trackerTab = tabSource === 'tracker'

      // One write per change, the clear included: an empty bar drops its key.
      React.useEffect(() => {
        writeFilterSnapshot(filterStorage(), { query, filters })
      }, [query, filters])

      // Done keeps its own key, and its snapshot accepts the fixed status.
      React.useEffect(() => {
        writeFilterSnapshot(filterStorage(), { query: doneQuery, filters: doneFilters }, DONE_FILTERS_KEY, { allowDone: true })
      }, [doneQuery, doneFilters])

      // The session keeps the view: the tab, and the section standing in for
      // Settings. The resting dashboard still drops the key.
      React.useEffect(() => {
        writeStoredView(filterStorage(), { tab, settingsView }, TAB_IDS, SETTINGS_IDS)
      }, [tab, settingsView])

      // The panel is remounted on every view switch: forcing a fresh read at
      // mount would pay the whole tracker round-trip on every return to
      // Missions. The server cache (60 s) is read instead; only the explicit
      // Refresh button and the 60 s tick ask for a fresh read.
      //
      // Each read takes a generation: a list answer that left before a newer
      // read cannot overwrite the newer view when it lands late (a slow mount
      // read coming back after a creation, for instance).
      const readGeneration = React.useRef(0)
      const load = React.useCallback(({ silent = false, refresh = false } = {}) => {
        if (!silent) setView((previous) => ({ ...previous, loading: true }))
        readGeneration.current += 1
        const generation = readGeneration.current
        const url = refresh ? `${LIST_URL}?refresh=1` : LIST_URL
        return fetch(url, { headers: { accept: 'application/json' } })
          .then((response) => response.json())
          .then((data) => {
            // A stale answer says nothing about the current list: the newer
            // read owns the view, and the created row stays with it.
            if (generation !== readGeneration.current) return data?.missions ?? []
            if (data?.error) throw new Error(data.error)
            const missions = data?.missions ?? []
            const errors = data?.errors ?? []
            setView((previous) => ({
              loading: false,
              count: errors.length === 0
                ? missions.filter((mission) => mission.state !== 'done').length
                : previous.count,
              missions,
              errors,
              workspaceId: data?.workspaceId ?? null,
              workspaceRoot: data?.workspaceRoot ?? null,
            }))
            return missions
          })
          .catch((error) => {
            if (generation !== readGeneration.current) return []
            // A silent refresh that fails must not empty the list.
            setView((previous) => ({
              loading: false,
              count: previous.count,
              workspaceId: previous.workspaceId,
              workspaceRoot: previous.workspaceRoot,
              missions: silent ? previous.missions : [],
              errors: [{ project: 'panel', message: error?.message ?? 'read failed' }],
            }))
          })
      }, [])

      // A created mission is proved by name, not by assumption: the drawer
      // closes, the open list is read with `refresh=1`, and the row the tracker
      // named opens. If the refreshed page does not carry it, no drawer opens.
      const onCreated = (created) => {
        setCreating(false)
        setSelected(null)
        return load({ refresh: true }).then((missions) => {
          const found = (missions ?? []).find((mission) => mission.key === created?.key)
          if (found) setSelected(found)
        })
      }

      // The closed read has its own perimeter and its own cache: `?done=1` asks
      // the server for the declared closed missions, and refresh keeps that
      // perimeter too instead of mixing it with the open list. A read that came
      // back whole proves the badge's number on the same perimeter; a partial
      // or failed one leaves the count where it was.
      const loadDone = React.useCallback(({ silent = false, refresh = false } = {}) => {
        if (!silent) setDoneView((previous) => ({ ...previous, loading: true }))
        const url = `${LIST_URL}?done=1${refresh ? '&refresh=1' : ''}`
        return fetch(url, { headers: { accept: 'application/json' } })
          .then((response) => response.json())
          .then((data) => {
            if (data?.error) throw new Error(data.error)
            const missions = data?.missions ?? []
            const errors = data?.errors ?? []
            setDoneView((previous) => ({
              loading: false,
              missions,
              errors,
              workspaceId: data?.workspaceId ?? null,
              workspaceRoot: data?.workspaceRoot ?? null,
              count: errors.length === 0
                ? missions.filter((mission) => mission.state === 'done').length
                : previous.count,
            }))
          })
          .catch((error) => {
            setDoneView((previous) => ({
              loading: false,
              workspaceId: previous.workspaceId,
              workspaceRoot: previous.workspaceRoot,
              missions: silent ? previous.missions : [],
              errors: [{ project: 'panel', message: error?.message ?? 'read failed' }],
              count: previous.count,
            }))
          })
      }, [])

      // The Done badge's number, read at mount: the tab must answer without
      // being opened. The route asks the Done perimeter and shares the read
      // with the lines — when the panel lands on Done, both effects join one
      // tracker round-trip. Only a whole answer sets it — a failure or a
      // partial read keeps the count already shown, so the tab never blanks or
      // proves a number the panel does not have.
      const loadDoneCount = React.useCallback(() => {
        return fetch(DONE_COUNT_URL, { headers: { accept: 'application/json' } })
          .then((response) => response.json())
          .then((data) => {
            if (Array.isArray(data?.errors) && data.errors.length > 0) return
            const count = Number(data?.count)
            if (Number.isInteger(count) && count >= 0) {
              setDoneView((previous) => ({ ...previous, count }))
            }
          })
          .catch(() => { /* the badge keeps the count it has */ })
      }, [])

      // The badge's count costs no git process, so the panel reads it at mount
      // even while another tab is open. A failed read keeps the count already
      // shown: the tick retries, and the tab never blanks or reports a zero it
      // cannot prove.
      const loadRepositoryCount = React.useCallback(() => {
        return fetch(REPOSITORIES_COUNT_URL, { headers: { accept: 'application/json' } })
          .then((response) => response.json())
          .then((data) => {
            const count = Number(data?.count)
            if (Number.isInteger(count) && count >= 0) setRepositoryCount(count)
          })
          .catch(() => { /* the badge keeps the count it has */ })
      }, [])

      // The Tasks badge's number, read at mount from the local store alone.
      // The count travels with the read's errors like the Done badge's: a store
      // the route could not read proves no number, so the tab keeps its loader.
      const loadTaskCount = React.useCallback(() => {
        return fetch(TASKS_COUNT_URL, { headers: { accept: 'application/json' } })
          .then((response) => response.json())
          .then((data) => {
            if (Array.isArray(data?.errors) && data.errors.length > 0) return
            const count = Number(data?.count)
            if (Number.isInteger(count) && count >= 0) setTaskCount(count)
          })
          .catch(() => { /* the badge keeps the count it has */ })
      }, [])

      // The dashboard's digest, read through the host's five-minute memory.
      // Opening the tab and its tick both pay this cache, so a minute of ticks
      // costs one scan; only the section's Retry asks for a new one.
      const loadSummary = React.useCallback(({ refresh = false } = {}) => {
        const url = refresh ? `${REPOSITORIES_SUMMARY_URL}?refresh=1` : REPOSITORIES_SUMMARY_URL
        setSummaryView((previous) => ({ ...previous, loading: true }))
        return readRoute(url)
          .then((data) => setSummaryView({ loading: false, data, error: null }))
          // A failed read keeps the rows it already has and names the failure:
          // the section shows both, and never a zero it cannot prove.
          .catch((error) => {
            setSummaryView((previous) => ({
              loading: false,
              data: previous.data,
              error: error?.message ?? 'scan failed',
            }))
          })
      }, [])

      // The three counts are read at mount too: a badge must answer without its
      // tab being opened. The repository count pays no git process, the Tasks
      // count reads only the local store, and the Done count shares the closed
      // read with the Done tab: no tracker read is paid twice when the two land
      // together.
      React.useEffect(() => {
        load()
        loadDoneCount()
        loadRepositoryCount()
        loadTaskCount()
      }, [load, loadDoneCount, loadRepositoryCount, loadTaskCount])

      // Opening Done pays the closed read once; the server caches it for 60 s
      // and shares the read still in flight with the badge above. A panel that
      // lands on Done reads its lines at mount as well, but any other tab reads
      // no closed lines at all.
      React.useEffect(() => {
        if (tab !== 'done') return undefined
        loadDone()
        return undefined
      }, [tab, loadDone])

      // The dashboard owns its digest: it reads it when the tab opens, and the
      // tick keeps it fresh. Another tab never pays the read.
      React.useEffect(() => {
        if (tab !== 'dashboard') return undefined
        loadSummary()
        return undefined
      }, [tab, loadSummary])

      // The tick keeps the perimeter of the open view: Done refreshes the
      // closed read, the tracker views refresh the open one — Settings reads
      // neither, so its tick only keeps the badge. The repository count is
      // refreshed whatever the tab, Done included.
      React.useEffect(() => {
        const timer = setInterval(() => {
          if (document.hidden) return
          // The dashboard pays the cached digest, not the scan it answers from.
          if (tab === 'dashboard') loadSummary()
          else if (tab === 'done') loadDone({ silent: true, refresh: true })
          else if (trackerTab) load({ silent: true, refresh: true })
          loadRepositoryCount()
        }, REFRESH_MS)
        return () => clearInterval(timer)
      }, [load, loadDone, tab, trackerTab, loadRepositoryCount, loadSummary])

      // The outline reads the checklists when the Missions or Done tab opens,
      // not on every keystroke: the host keeps a 30 s cache, and the field
      // matches in memory. Leaving the tab drops the read; coming back asks
      // again.
      React.useEffect(() => {
        if (tab !== 'missions' && tab !== 'done') return undefined
        let live = true
        fetch(CHECKLIST_INDEX_URL, { headers: { accept: 'application/json' } })
          .then((response) => response.json())
          .then((data) => {
            if (!live || !data || Array.isArray(data.errors) && data.errors.length > 0) return
            const index = {}
            for (const mission of data.missions ?? []) index[mission.key] = mission
            setChecklistIndex(index)
          })
          .catch(() => { /* the tree shows no lines until the next opening */ })
        return () => { live = false }
      }, [tab])

      const { count, loading, missions, errors, workspaceId, workspaceRoot } = view
      // Done is a perimeter, not a tab looking at the open list: its rows, its
      // failures and its loading come from its own read. The client keeps the
      // promise too — a stale or mixed payload never shows an open mission here.
      const doneTab = tab === 'done'
      const doneMissions = doneView.missions.filter((mission) => mission.state === 'done')
      const activeMissions = doneTab ? doneMissions : missions
      const activeErrors = doneTab ? doneView.errors : errors
      const activeLoading = doneTab ? doneView.loading : loading
      // One read feeds every open tracker tab: Dashboard and Missions share this
      // list, so they share its failure too. The source is declared above, by
      // the tab or by the Settings section, never copied into a condition.
      const failed = activeErrors.length > 0
      // The header and the Missions badge count open work: a done mission the
      // Done view shows is history, not a mission waiting on anyone.
      const openMissions = missions.filter((mission) => mission.state !== 'done')
      const projectCount = new Set(openMissions.map((mission) => mission.project).filter(Boolean)).size
      // One way into a repository drawer, so the tab's row and the dashboard's
      // digest rows count the same gesture from the same place.
      const openRepository = (repository) => {
        if (!repository) return
        track('repository.open', repository.name)
        setRepository(repository)
      }

      const changeTheme = (value) => {
        track('action.theme', value)
        setTheme(value)
        try { localStorage.setItem(THEME_KEY, value) } catch { /* storage is optional */ }
      }

      // The declaration route already wrote the file; reflect it without a
      // full reload so the drawer and the session gate see the new values.
      const applyDeclaration = (saved) => {
        // A split mission's answer carries the complete list; a legacy save
        // drops it, so the row falls back to its single pair.
        const declared = (mission) => {
          if (mission.key !== saved.key) return mission
          const next = { ...mission, folder: saved.folder, branch: saved.branch, base: saved.base }
          if (Array.isArray(saved.branches)) next.branches = saved.branches
          else delete next.branches
          return next
        }
        setView((previous) => ({ ...previous, missions: previous.missions.map(declared) }))
        // The Done view is a second copy of the same rows: a save made from
        // its drawer must not leave its own list stale.
        setDoneView((previous) => ({ ...previous, missions: previous.missions.map(declared) }))
        setSelected((previous) => (previous ? declared(previous) : previous))
      }
      // A repository write changes which checkout works the mission: the row
      // follows the choice at once, then the host re-attributes it from the
      // declaration (a folder that names no repository stays without one).
      const applyProject = ({ key, project }) => {
        const update = (mission) => {
          if (mission.key !== key) return mission
          const choice = (mission.projectChoices ?? []).find((entry) => entry.id === project) ?? null
          return { ...mission, project: project ?? null, projectName: choice?.name ?? null, repo: choice?.repo ?? null }
        }
        setView((previous) => ({ ...previous, missions: previous.missions.map(update) }))
        setDoneView((previous) => ({ ...previous, missions: previous.missions.map(update) }))
        setSelected((previous) => (previous && previous.key === key ? update(previous) : previous))
        load({ silent: true })
      }

      // A priority write touches one field only: the declaration (folder,
      // branch, base) stays as the tracker list carried it.
      const applyPriority = (saved) => {
        setView((previous) => ({
          ...previous,
          missions: previous.missions.map((mission) => (
            mission.key === saved.key ? { ...mission, priority: saved.priority } : mission
          )),
        }))
        setDoneView((previous) => ({
          ...previous,
          missions: previous.missions.map((mission) => (
            mission.key === saved.key ? { ...mission, priority: saved.priority } : mission
          )),
        }))
        setSelected((previous) => (
          previous && previous.key === saved.key ? { ...previous, priority: saved.priority } : previous
        ))
      }
      // A points write touches one field only, like the priority: the
      // declaration stays as the tracker list carried it.
      const applyPoints = (saved) => {
        setView((previous) => ({
          ...previous,
          missions: previous.missions.map((mission) => (
            mission.key === saved.key ? { ...mission, points: saved.points } : mission
          )),
        }))
        setDoneView((previous) => ({
          ...previous,
          missions: previous.missions.map((mission) => (
            mission.key === saved.key ? { ...mission, points: saved.points } : mission
          )),
        }))
        setSelected((previous) => (
          previous && previous.key === saved.key ? { ...previous, points: saved.points } : previous
        ))
      }
      // A pin touches one flag only: the tracker list's copy, the Done copy and
      // the drawer all move together, without a new read.
      const applyPin = (saved) => {
        const pinned = saved.pinned === true
        setView((previous) => ({
          ...previous,
          missions: previous.missions.map((mission) => (
            mission.key === saved.key ? { ...mission, pinned } : mission
          )),
        }))
        setDoneView((previous) => ({
          ...previous,
          missions: previous.missions.map((mission) => (
            mission.key === saved.key ? { ...mission, pinned } : mission
          )),
        }))
        setSelected((previous) => (
          previous && previous.key === saved.key ? { ...previous, pinned } : previous
        ))
      }
      // Archiving takes the folders out of Done: the rows leave both copies at
      // once, the badge drops them without waiting, a drawer showing one of
      // them closes, and the closed read refreshes without asking the tracker
      // for keys the machine no longer declares. One reducer for the drawer's
      // single entry and the list's batch.
      const applyArchive = (archived) => {
        const batch = Array.isArray(archived)
        const entries = batch ? archived : [archived]
        const keys = new Set(entries.map((entry) => entry?.key).filter(Boolean))
        if (keys.size === 0) {
          return
        }
        const drop = (previous) => ({
          ...previous,
          missions: previous.missions.filter((mission) => !keys.has(mission.key)),
        })
        // The count follows the rows at once, then the fresh read confirms it.
        const dropCount = (previous) => ({
          ...previous,
          count: typeof previous.count === 'number' ? Math.max(0, previous.count - keys.size) : previous.count,
        })
        setView(drop)
        setDoneView((previous) => dropCount(drop(previous)))
        // The drawer's single entry keeps its historical gesture — a plain
        // close — and a batch closes the drawer only when it shows an archived
        // mission: an unrelated selection survives the list's gesture.
        if (batch) {
          setSelected((previous) => (previous && keys.has(previous.key) ? null : previous))
        } else {
          setSelected(null)
        }
        loadDone({ silent: true, refresh: true })
      }
      const hero = theme === 'default' ? null : h('div', { className: 'missions-hero', 'aria-hidden': 'true' },
        h('div', { className: 'missions-hero-frame' },
          h('img', { className: 'missions-hero-photo', src: ART.village, alt: '' }),
        ),
        h('div', { className: 'missions-hero-air' },
          ...Array.from({ length: HERO_MOTES.count }, (_, index) => h('i', {
            key: index,
            style: {
              left: `${HERO_MOTES.left.base + ((index * HERO_MOTES.left.step) % HERO_MOTES.left.span)}%`,
              bottom: `${HERO_MOTES.bottom.base + ((index * HERO_MOTES.bottom.step) % HERO_MOTES.bottom.span)}px`,
              animationDelay: `${(-(((index + 1) * HERO_MOTES.delay.step) % HERO_MOTES.period)).toFixed(HERO_MOTES.delay.decimals)}s`,
            },
          })),
        ),
        h('div', { className: 'missions-hero-bubble' },
          h('b', null, `${openMissions.length} mission${openMissions.length === 1 ? '' : 's'}!`),
          h('span', null, `${projectCount} project${projectCount === 1 ? '' : 's'}`),
        ),
        h('div', { className: 'missions-hero-avatar' },
          h('img', { src: ART.avatar, alt: '' }),
        ),
      )
      // The batch gesture is one request for the rendered keys: the child owns
      // the two-click state, this function pays the read and applies the result.
      // `applyArchive` is the one reducer of the removal, single entry or batch.
      const archiveBatch = async (keys) => {
        track('mission.archive.batch', String(keys.length))
        const projects = {}
        for (const mission of doneView.missions ?? []) {
          if (keys.includes(mission.key)) projects[mission.key] = mission.project ?? ''
        }
        const response = await fetch(ARCHIVE_BATCH_URL, {
          method: 'POST',
          headers: { accept: 'application/json', 'content-type': 'application/json' },
          body: JSON.stringify({ keys, projects }),
        })
        const data = await response.json().catch(() => ({}))
        if (!response.ok) throw new Error(data?.error ?? `archive failed (${response.status})`)
        const archived = Array.isArray(data.archived) ? data.archived : []
        const refused = Array.isArray(data.refused) ? data.refused : []
        if (archived.length > 0) {
          applyArchive(archived)
        }
        return { archived, refused }
      }
      // The view names the keys the tree shows; this function only owns the
      // request. Null outside Done, so the open list and the dashboard count
      // nothing and render no batch button.
      const archiveAll = doneTab ? { onConfirm: archiveBatch } : null
      // One gesture per change of the bar, whatever the dimension: the tally
      // reads which filters people actually reach for, not how many clicks the
      // menu needed.
      const onFilter = (key, value) => {
        track(`filter.${key}`, Array.isArray(value) ? value.join(',') : value)
        if (doneTab) setDoneFilters((previous) => ({ ...previous, [key]: value, state: ['done'] }))
        else setFilters((previous) => ({ ...previous, [key]: value }))
      }
      const onClear = () => {
        track('filter.clear', doneTab ? 'done' : 'open')
        // Done's status is fixed: clearing keeps the view's perimeter.
        if (doneTab) setDoneFilters({ ...EMPTY_FILTERS, state: ['done'] })
        else setFilters({ ...EMPTY_FILTERS })
      }
      const onQuery = (next) => {
        if (doneTab) setDoneQuery(next)
        else setQuery(next)
      }
      // The search box is counted when it is left, not on every keystroke: one
      // intention, one gesture — and the term itself is the useful detail.
      const onSearchEnd = (value) => {
        const term = String(value ?? '').trim()
        if (term) track('filter.search', term)
      }

      // The queue opens a session from its own row, through the same helper the
      // drawer uses: the prompt is written in the composer, nothing is sent.
      // The tally tells the row's source apart from the drawer's.
      const startDashboardSession = async (mission) => {
        const step = missionStep(mission)
        setDashboardNote(null)
        track('mission.session', 'bar:dashboard')
        try {
          const { prefilledBy, openedBy, uiError } = await openMissionSession(
            services, missionSessionPrompt(mission), view.workspaceId, view.workspaceRoot,
            `${mission.key} · ${step ?? 'session'}`,
          )
          if (uiError) setDashboardNote({ error: true, text: `Session not opened: ${uiError}` })
          else if (!openedBy && !prefilledBy) setDashboardNote({ error: false, text: 'Session created — pick it in the sidebar.' })
        } catch (error) {
          setDashboardNote({ error: true, text: `Session not opened: ${error?.message ?? error}` })
        }
      }

      // The pin is the queue's other measured gesture: one POST writes
      // `pins.yml`, and the refreshed flag moves the row to the Pinned group
      // without a tracker read.
      const pinDashboardMission = async (mission) => {
        if (pinningKey !== null) return
        const next = mission.pinned !== true
        track('mission.action', 'pin')
        track('mission.pin', next ? 'pin' : 'unpin')
        setPinningKey(mission.key)
        setDashboardNote(null)
        try {
          const response = await fetch(PIN_URL, {
            method: 'POST',
            headers: { accept: 'application/json', 'content-type': 'application/json' },
            body: JSON.stringify({ key: mission.key, pinned: next }),
          })
          const data = await response.json().catch(() => ({}))
          if (!response.ok) throw new Error(data?.error ?? `pin failed (${response.status})`)
          applyPin({ key: mission.key, pinned: next })
        } catch (error) {
          setDashboardNote({ error: true, text: `Pin failed: ${error?.message ?? error}` })
        } finally {
          setPinningKey(null)
        }
      }

      const refreshDashboard = () => {
        setDashboardNote(null)
        track('list.refresh', 'dashboard')
        load({ refresh: true })
        return loadSummary({ refresh: true })
      }

      // Opening a mission is one gesture wherever the row lives: the list, the
      // Done list and the dashboard queue all come through here.
      // `from` names the gesture and its source: the tree's Enter or click
      // opens from a row, the dashboard queue passes `dashboard`.
      const openMission = (mission, from = 'row') => {
        track('mission.open', from)
        setSelected(mission)
      }

      // The outline offers two ways into the declaration the drawer already
      // owns: the mission it is looking at, and the key the field types. Both
      // open that drawer — no second form, no second route.
      const outlineActions = [
        { id: 'declare-mission', label: 'Declare a mission', keywords: ['declare', 'branch', 'base'] },
        { id: 'declare-tracker', label: 'Declare from a tracker key', keywords: ['declare', 'tracker', 'key'] },
      ]
      const runOutlineAction = (action, entry) => {
        const typed = String(query ?? '').trim()
        const target = action.id === 'declare-tracker'
          ? activeMissions.find((mission) => mission.key.toLowerCase() === typed.toLowerCase())
            ?? activeMissions.find((mission) => outlineQuery(mission.key) === outlineQuery(typed))
          : entry?.row?.mission ?? entry?.row ?? null
        if (target && target.key) openMission(target, 'row')
      }

      // A view gesture counts the view it opens. Settings counts the section it
      // shows, so the registry keeps naming `tab.usage` and `tab.workflows`;
      // one emission point covers the tabs and the section switches.
      const countTab = (next) => {
        const viewed = next === 'settings' ? settingsView : next
        track(`tab.${viewed}`)
      }

      // A tab switch closes the repository drawer: the drawer belongs to the
      // tab that opened it, and a repository selected there has no meaning on
      // the mission tabs.
      const changeTab = (next) => {
        // Clicking the view already open is not using it: a gesture counts when
        // the view really changes.
        if (next !== tab) countTab(next)
        setTab(next)
        setRepository(null)
        // The creation form belongs to the Missions tab: another tab closes it.
        if (creating) setCreating(false)
      }

      // A section switch stays on the Settings tab: it counts like a tab
      // gesture, and does not touch the repository drawer it cannot own.
      const changeSettingsView = (next) => {
        if (next !== settingsView) countTab(next)
        setSettingsView(next)
      }

      // A tab carries the count its badge names, and says whether the panel is
      // still waiting for it. The four counts are `null` until a whole answer
      // proves them — the tab then draws the theme's refresh drawing in the
      // pill the number will take, never a zero nobody proved.
      const tabBadge = (entry) => {
        if (entry.badge === 'missions') return typeof count === 'number' ? { count } : { loading: true }
        if (entry.badge === 'done') return typeof doneView.count === 'number' ? { count: doneView.count } : { loading: true }
        if (entry.badge === 'tasks') return typeof taskCount === 'number' ? { count: taskCount } : { loading: true }
        if (entry.badge === 'repositories') return typeof repositoryCount === 'number' ? { count: repositoryCount } : { loading: true }
        return null
      }

      const tabBar = h('div', { className: 'missions-tabs', role: 'tablist', 'aria-label': 'Missions views' },
        TABS.map((entry) => {
          const badge = tabBadge(entry)
          return h('button', {
            key: entry.id,
            type: 'button',
            role: 'tab',
            className: 'missions-tab',
            'aria-selected': tab === entry.id ? 'true' : 'false',
            'aria-controls': `missions-view-${entry.id}`,
            id: `missions-tab-${entry.id}`,
            onClick: () => changeTab(entry.id),
          },
            h(TabIcon, { key: 'icon', theme, id: entry.id }),
            entry.label,
            badge === null
              ? null
              : badge.loading
                ? h('span', {
                    className: 'missions-tab-count missions-tab-count-loader',
                    title: 'Loading…',
                  }, h(RefreshIcon, { theme }))
                : h('span', { className: 'missions-tab-count' }, String(badge.count)),
          )
        }),
      )

      const missionDrawer = selected === null
        ? null
        : h(MissionDrawer, {
            key: selected.key,
            mission: selected,
            services,
            workspaceId,
            workspaceRoot,
            origin: tab,
            onOpenFullMission: tab === 'dashboard' ? () => changeTab('missions') : undefined,
            onClose: () => setSelected(null),
            onSaved: applyDeclaration,
            onProjectSaved: applyProject,
            onPrioritySaved: applyPriority,
            onPointsSaved: applyPoints,
            onPinSaved: applyPin,
            onArchived: applyArchive,
            theme,
          })

      const createDrawer = tab === 'missions' && creating
        ? h(MissionCreateDrawer, { key: 'create', onClose: () => setCreating(false), onCreated })
        : null

      const emptyDrawer = h('aside', { className: 'missions-drawer missions-drawer--empty', 'aria-label': 'Mission details' },
        h('p', { className: 'missions-drawer-hint' }, 'Select a mission to see its details and act on it.'),
      )

      // Settings is read-only and its sections take the whole width: the
      // mission drawer has nothing to say there.
      const tabDrawer = tab === 'settings' || tab === 'tasks'
        ? null
        : tab === 'repositories'
        ? repository
          ? h(RepositoryDrawer, {
              key: repository.name,
              repository,
              services,
              workspaceId,
              onClose: () => setRepository(null),
              theme,
            })
          : h('aside', { className: 'missions-drawer missions-drawer--empty', 'aria-label': 'Repository details' },
              h('p', { className: 'missions-drawer-hint' }, 'Select a repository to see its remote, its upstream and its last commits.'),
            )
        : tab === 'dashboard'
        ? missionDrawer ?? emptyDrawer
        : tab === 'missions'
        ? createDrawer ?? missionDrawer ?? emptyDrawer
        : missionDrawer ?? emptyDrawer

      return h('div', {
        className: 'missions-panel',
        'data-theme': theme,
        'data-skin': theme === 'default' ? undefined : 'paper',
        ref: panelBox,
        onPointerOver: onTipOver,
        onPointerOut: onTipLeave,
        onPointerDown: onTipDown,
        onFocusIn: onTipFocus,
        onFocusOut: onTipLeave,
      },
        hero,
        h('header', { className: theme === 'default' ? 'missions-head' : 'missions-head missions-head--hero' },
          theme === 'default'
            ? null
            : h('div', { className: 'missions-kicker' },
                h('span', { className: 'missions-kicker-rule' }),
                'Konoha · mission log',
              ),
          h('h1', { className: 'missions-title' }, 'Missions',
            theme === 'default'
              ? null
              : h('span', { className: 'missions-title-mark', 'aria-hidden': 'true' }, '忍'),
          ),
          h('span', { className: 'missions-scope' },
            `assigned to me · ${openMissions.length} open · ${projectCount} project${projectCount === 1 ? '' : 's'}`,
          ),
          h('div', { className: 'missions-actions' },
            h(ThemeSelect, { value: theme, onChange: changeTheme }),
          ),
        ),
        tabBar,

        trackerTab && failed
          ? h('div', { className: 'missions-errors', role: 'alert' },
              activeErrors.map((error, index) => h('div', { className: 'missions-error', key: `${error.project}-${index}` },
                h('b', null, error.project),
                h('span', null, error.message),
              )),
              h('button', {
                type: 'button',
                className: 'missions-retry',
                onClick: () => {
                  track('list.retry', doneTab ? 'done' : 'open')
                  return doneTab ? loadDone({ refresh: true }) : load({ refresh: true })
                },
              }, 'Retry'),
            )
          : null,

        h('div', { className: 'missions-content', 'data-view': tab },
          tab === 'tasks'
            ? h(TasksView, {
                theme,
                services,
                workspaceId: view.workspaceId,
                workspaceRoot: view.workspaceRoot,
                onCount: setTaskCount,
              })
            : h('div', {
                className: 'missions-body',
                role: 'tabpanel',
                id: `missions-view-${tab}`,
                'aria-labelledby': `missions-tab-${tab}`,
              },
              tab === 'settings'
                ? h(SettingsView, { theme, view: settingsView, onChange: changeSettingsView },
                    settingsSection.id === 'usage' ? h(UsageTab, { theme })
                      : settingsSection.id === 'workflows' ? h(WorkflowsView, null)
                      : h(PlaybookView, null),
                    settingsSection.id === 'usage'
                      ? h('div', { className: 'missions-settings-note', role: 'note', 'aria-label': 'Usage details' },
                          h('p', { className: 'missions-settings-note-text' },
                            'Every gesture the panel counted, in a file this machine keeps. A recommendation is a reading of the counts, not an order: the panel never deletes anything.'),
                        )
                      : null)
                : tab === 'repositories'
                ? h(RepositoriesView, {
                    theme,
                    onOpen: openRepository,
                    // The tab's checkout gestures remove a folder: a drawer open
                    // on it has nothing left to describe, so it closes with it.
                    onRemoved: (worktree) => { if (repository && repository.name === worktree.name) setRepository(null) },
                  })
                : tab === 'done'
                ? h(MissionsView, {
                    missions: doneMissions, query: doneQuery, onQuery, onSearchEnd, filters: doneFilters, onFilter, onClear,
                    onSelect: openMission, theme, loading: doneView.loading, failed,
                    onRefresh: () => { track('list.refresh', 'done'); return loadDone({ refresh: true }) },
                    emptyText: 'No done mission declared on this machine.',
                    allowDone: true, label: 'Done outline', footLabel: 'done',
                    checklists: checklistIndex, selected,
                    // The batch gesture belongs to Done only: the open list and
                    // the dashboard pass no prop, so they render no button.
                    archiveAll,
                  })
                : tab === 'dashboard'
                ? h(DashboardView, {
                    missions,
                    loading,
                    theme,
                    failed,
                    segment: dashboardSegment,
                    onSegment: setDashboardSegment,
                    epic: dashboardEpic,
                    onEpic: setDashboardEpic,
                    note: dashboardNote,
                    onOpen: (mission) => openMission(mission, 'dashboard'),
                    onOpenAll: () => { setSelected(null); changeTab('missions') },
                    onRefresh: refreshDashboard,
                    onSession: startDashboardSession,
                    onPin: pinDashboardMission,
                    pinBusy: pinningKey,
                    summary: summaryView.data,
                    // Only a read that failed carries an error: a warm refresh
                    // keeps the data the section already shows.
                    summaryError: summaryView.error,
                    onOpenSection: (next) => changeTab(next),
                    // A row of the digest opens what it names: the repository
                    // drawer for a checkout. The tab follows, so the drawer is
                    // not a ghost.
                    onOpenRepository: (repository) => {
                      changeTab('repositories')
                      openRepository(repository)
                    },
                    onRetrySummary: () => { track('list.retry', 'summary'); return loadSummary({ refresh: true }) },
                  })
                : h(MissionsView, {
                    missions, query, onQuery, onSearchEnd, filters, onFilter, onClear,
                    onSelect: openMission, theme, loading, failed,
                    onRefresh: () => { track('list.refresh', 'open'); return load({ refresh: true }) },
                    // Only this tab creates: the button opens the form in the
                    // drawer's place, and the form closes onto the new row.
                    onNew: () => { setSelected(null); setCreating(true) },
                    checklists: checklistIndex,
                    actions: outlineActions,
                    onAction: runOutlineAction,
                    selected,
                  }),
              ),
          tabDrawer,
        ),
        // The layer is always mounted, empty and hidden: one node for the
        // panel, so a test can prove there is exactly one, and so the box it
        // must measure already exists when a trigger names a gesture.
        h('div', {
          className: 'missions-tip',
          role: 'tooltip',
          ref: tipBox,
          'data-side': tip === null ? 'top' : tip.side,
          'data-shown': tip === null || !tip.placed ? 'false' : 'true',
          'aria-hidden': tip === null || !tip.placed ? 'true' : undefined,
          style: tip === null || !tip.placed ? undefined : { top: `${tip.top}px`, left: `${tip.left}px` },
        }, tip === null ? '' : tip.text),
      )
    }

    exports.apply = function apply(ctx) {
      appContext = ctx
      ctx.effect(() => {
        const style = document.createElement('style')
        style.dataset.plugin = 'dsh-missions'
        style.textContent = CSS + THEME_CSS
        document.head.append(style)
        return () => style.remove()
      }, 'dsh-missions: styles')

      ctx.slots.inject('sidebar.panellist', () =>
        ctx.slots.register(
          { name: 'sidebar.panellist', id: 'missions', order: -20, label: 'Missions' },
          MissionsGlyph,
        ),
      )

      ctx.slots.inject('main', () =>
        ctx.slots.register(
          { name: 'main', key: 'missions', inject: () => ({ services: { getService: (name) => { try { return ctx.get(name) } catch { return null } } } }) },
          MissionsPanel,
        ),
      )
    }

    exports.inject = ['slots']

    return module.exports
  },
})
