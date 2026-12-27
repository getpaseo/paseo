# Phase 7 — QA Matrix: Popup/OAuth + Settings Residuals

- **Data:** 2026-12-27
- **Worktree / branch / HEAD:** `feat/browser-popup-qa` @ `22ec20ebb434305e7c47a104830ebea40eed79c1` (upstream/main, riallineato)
- **Scope di questa passata:** Task 1 soltanto — ledger dei Residuals di Settings > Browser e template per la QA manuale popup/OAuth. **Zero codice prodotto**, nessun fix, nessun commit/push/PR.
- **REV-06 (checkpoint umano):** gli agenti NON eseguono mai flow con credenziali reali e non dichiarano esiti da typecheck o lettura statica. I flow con credenziali sono eseguiti solo da Davide o con un account di test dedicato (Task 2). Gli agenti possono eseguire solo i controlli non-credentialed della sezione 3.
- **PR aperte, non toccate in questa passata:** #15150 (permessi), #15189 (find/zoom), #15204 (download + 401), #15211 (history), #15220 (bench lag, inconclusive). Phase 7 traccia i residuals di #15150 / Phase 1 / Phase 3; non riapre né modifica quelle PR.
- **End-state ammessi nel ledger:** `closed-in-1/3` (chiuso da Phase 1 o 3, con prova), `closed-here` (già vero su upstream corrente, verificato staticamente con file:line, nessun cambio di codice in Phase 7), `deferred-with-reason` (owner + motivo espliciti).

---

## 1. Residuals ledger — Settings > Browser

Metodo: lettura integrale di `07-CONTEXT.md` e `07-01-PLAN.md` di Phase 7, di `browser-data-section.tsx`, della window-open policy in `browser-webviews/` e del focus path in `resident-webviews.ts` / pane Electron; ricerche scoped (`rg`) su upstream `22ec20ebb` per permessi/grants, `will-download`, handler `login`, history/bookmarks, TODO/FIXME e chiavi i18n. Le assenze sono dichiarate come assenze su questo HEAD, non come difetti provati a runtime.

| ID | Residual | Owner | End-state | Evidenza su upstream `22ec20ebb` (file:line) |
|---|---|---|---|---|
| R-01 | Sezione permessi/grants in Settings > Browser: elenco grants per sito/profilo e revoca effettiva senza restart | Phase 1 / PR #15150 (aperta, non toccare) | **deferred-with-reason** — la superficie è il deliverable di #15150; su upstream non esiste ancora, quindi non è chiudibile qui | La schermata Settings monta una sola sezione browser: import `packages/app/src/screens/settings-screen.tsx:96`, render `{isDesktopApp ? <BrowserDataSection /> : null}` a `settings-screen.tsx:1869`. `BrowserDataSection` (`packages/app/src/desktop/browser/settings/browser-data-section.tsx:348`) contiene solo la card profili (`:507-548`). A monte, la sessione browser webview è deny-by-default: allowlist soli `fullscreen`/`clipboard-sanitized-write` (`packages/desktop/src/features/session-permissions.ts:15-18`) e handler installati in `session-permissions.ts:102-117`. Nessuna UI grants/revoke trovata nelle dir browser/desktop |
| R-02 | Forma del grant `media` (Q4): grant unico a livello permission vs grant separati per tipo di device (audio/video/screen) | Phase 1 — decisione di Davide prima del realignment di #15150 | **deferred-with-reason** — decisione aperta; su upstream il browser nega `media` (non è nell'allowlist), quindi non esiste un grant da separare | `session-permissions.ts:15-18` (allowlist senza `media`), `:110-115` (check/request handler browser). Il path audio-only esistente è della sessione app, non browser: `session-permissions.ts:149-150` e `:168-170`. Nota: il TODO in-code citato dal context di Phase 1 non è presente su questo HEAD (conteggio TODO/FIXME = 0 nel file, v. R-10) |
| R-03 | Clearing dei dati per profilo (default + profili custom, conferma distruttiva, reload dei guest) | preesistente su upstream | **closed-here** (verificato staticamente; nessun cambio Phase 7) | `browser-data-section.tsx:374-421` (`handleClearProfile` con `confirmDialog` distruttivo), `:423-425` (default), `:427-432` (custom), voce di menu Clear a `:326-332`; bridge `packages/desktop/src/preload.ts:155-159`; rimozione storage/cache/auth e reload guest in `packages/desktop/src/features/browser-profile.ts:261-279`, tipi storage a `:81-89` |
| R-04 | Download folder choice in Settings + opzione "ask where" per-download (con manager `will-download` per partizione) | Phase 3 / PR #15204 (aperta, non toccare) — qui solo tracking di chiusura | **deferred-with-reason** — deliverable Phase 3, assente su upstream | Nessun handler `will-download` per browser trovato su upstream (le occorrenze `download` in `packages/desktop/src/features` sono dell'auto-updater, es. `auto-updater.ts`). La superficie Settings in cui la scelta andrebbe ospitata oggi contiene solo profili: `browser-data-section.tsx:507-548`, montata a `settings-screen.tsx:1869` |
| R-05 | Clear della history browser (e superficie history/bookmarks) | Phase 4 / PR #15211 (aperta, non toccare) | **deferred-with-reason** — assente su upstream insieme alla superficie stessa | Nessun codice bookmarks/history browser nelle dir `packages/app/src/desktop/browser` e `packages/desktop/src/features/browser-*` (ricerca `bookmark`, `clearHistory`, `browserHistory`: 0 hit pertinenti); nessuna voce history nella sezione Settings (`browser-data-section.tsx:507-548` è solo profili) |
| R-06 | Basic Auth su 401: dialog per tab/profilo+origin/realm, nessuna persistenza credenziali, stato errore visibile su cancel (tracciato per completezza Phase 3) | Phase 3 / PR #15204 (aperta, non toccare) | **deferred-with-reason** — assente su upstream | Nessun handler di sessione `login` trovato in `packages/desktop/src` / `packages/app/src/desktop/browser` (ricerca `session.on('login')` / `'login'`: 0 hit); nessuna chiave i18n browser-auth (v. R-09) |
| R-07 | Copy/i18n `settings.general.browserData`: completezza chiavi 9/9 locali | Phase 7 (verifica) | **closed-here** (statico) | Definizione EN: 27 chiavi, `packages/app/src/i18n/resources/en.ts:3467-3498`. Parità verificata per conteggio chiavi del blocco in tutte le 9 locali: en `en.ts:3467`, es `es.ts:3375`, fr `fr.ts:3446`, ar `ar.ts:3374`, zh-CN `zh-CN.ts:3321`, pt-BR `pt-BR.ts:3357`, ja `ja.ts:3346`, ko `ko.ts:3382`, ru `ru.ts:3413` — 27/27 chiavi in ciascuna, 0 mancanti/extra vs EN. Le 24 chiavi usate dal componente (estrazione `settings.general.browserData.*` da `browser-data-section.tsx`) sono tutte definite in EN |
| R-08 | Copy/i18n `workspace.browser.profiles` (nomi/slug profili): completezza 9/9 | Phase 7 (verifica) | **closed-here** (statico) | 13 chiavi per locale, parità completa vs EN: en `en.ts:766`, es `es.ts:773`, fr `fr.ts:774`, ar `ar.ts:775`, zh-CN `zh-CN.ts:767`, pt-BR `pt-BR.ts:772`, ja `ja.ts:773`, ko `ko.ts:768`, ru `ru.ts:776` |
| R-09 | Copy/i18n per bookmarks / downloads browser / auth: namespace e chiavi 9/9 | Phase 3 (downloads/auth) e Phase 4 (bookmarks/history) | **deferred-with-reason** — le chiavi nascono con le feature (R-04/R-05/R-06); gate di merge per gli owner: chiavi nuove in tutte le 9 locali | Su upstream non esiste un namespace browser per bookmarks/downloads/auth: il blocco `workspace.browser` EN (`en.ts:760-830`) contiene `profiles`, `controls`, `annotate`, `devices`, `errors`, `routing`, `proxy`, `unavailable`, `session`. Il blocco `downloads:` a `en.ts:2782` è un namespace generico file-download/share, non la superficie browser-downloads |
| R-10 | TODO/FIXME residui nella superficie Settings browser e nelle seam popup/focus | Phase 7 (verifica) | **closed-here** | Conteggio TODO/FIXME = 0 in `browser-data-section.tsx` (unico file in `packages/app/src/desktop/browser/settings/`), `session-permissions.ts`, `packages/desktop/src/features/browser-webviews/window-open.ts`, `packages/app/src/desktop/browser/resident-webviews.ts`, `packages/desktop/src/main.ts` (su `22ec20ebb`) |
| R-11 | Tre chiavi i18n definite ma non usate: `browserData.clear`, `browserData.siteData`, `browserData.title` | cleanup cosmetico (owner Phase 7 a chiusura fase / maintainer) | **deferred-with-reason** — dead keys senza impatto utente; nessun cambio in questa passata (zero codice) | Definite in `title` en.ts:3468, `siteData` en.ts:3470, `clear` en.ts:3475 insieme alle altre 24; ricerca `browserData.clear/siteData/title` fuori da `i18n/resources`: 0 utilizzi. Le altre 24 chiavi del blocco sono usate dal componente |
| R-12 | Ereditarietà della partition nei popup (prerequisito statico POP-01) | Phase 7 (verifica statica; runtime in Task 2) | **closed-here** solo in senso statico — l'esito runtime resta `NOT RUN` fino alla matrix umana di sezione 2 | `buildBrowserPopupWebPreferences(openerSession)` restituisce `session: openerSession` senza campo `partition`: `window-open.ts:170-192`; il passaggio della sessione opener avviene in `packages/desktop/src/main.ts:289` e `:311-315` (`contents.session`). Test dedicato esistente: `window-open.test.ts:182-192` (v. sezione 3) |

Sintesi del ledger: chiusi qui solo R-03, R-07, R-08, R-10 e (staticamente) R-12. Restano deferred con owner: R-01/R-02 (Phase 1 / #15150), R-04/R-06/R-09-downloads-auth (Phase 3 / #15204), R-05/R-09-bookmarks (Phase 4 / #15211), R-11 (cleanup cosmetico). Nessun residual è dichiarato `closed-in-1/3` su evidenza runtime: le PR di Phase 1/3/4 sono ancora aperte e non sono state toccate.

---

## 2. Template matrix popup/OAuth — Task 2 umano (REV-06)

### Istruzioni di compilazione (per Davide / test account)

- Compilare **a mano**, una riga per esecuzione. Per ogni cella di esito scrivere `PASS`, `FAIL` oppure `NOT RUN` insieme all'evidenza osservata (passo eseguito + risultato visto/note). **Nessun PASS/FAIL è precompilato in questo template**: lo stato iniziale di ogni riga è `NOT RUN`, che significa "non ancora eseguita", non un esito.
- Mai con credenziali reali dell'utente in sessioni agente: usare solo Davide in prima persona o un account di test dedicato. Gli agenti non eseguono questi flow.
- Registrare per ogni riga: build (commit/version desktop), versione Electron, OS, data e tester. Senza versioni la riga non è valida come evidenza.
- **Partition corretta — come verificarla (non a occhio):** la partition attesa dipende da route+profilo (`packages/desktop/src/features/browser-partition.ts:8-11`): locale/default = `persist:paseo-browser`; locale/profilo = `persist:paseo-profile-<slug>`; host/default = `persist:paseo-browser-host-<16hex>`; host/profilo = `persist:paseo-browser-host-<16hex>-profile-<slug>`. Verificare con il **test differenziale di sessione**: (1) completare il sign-in nel profilo/posto di origine; (2) ricaricare/riaprire lo stesso sito nello stesso profilo e confermare che la sessione persiste; (3) aprire lo stesso sito in un **altro** profilo (o route) e confermare che la sessione **non** è condivisa (richiesta di sign-in). Se il popup eredita la sessione dell'opener, il passo (2) è `PASS` per la partition; se il sito risulta già loggato anche nell'altro profilo senza sign-in, è `FAIL` (partition sbagliata/condivisa). Annotare slug profilo e route usati nella colonna partition.
- **Failure path = UI azionabile, non solo log:** per blocked / user-closed / network error annotare esattamente cosa vede l'utente (toast, stato nel pane, pulsante retry/close) e cosa può fare. Un fallimento silenzioso (nessun feedback in UI) si registra come `FAIL` per quella riga: è il difetto riprodotto che poi alimenta Task 3.
- Ogni `FAIL` riprodotto deve avere: build + Electron version, profilo/route, passi numerati, esito osservato, eventuale screenshot. Senza riproduzione registrata qui, nessun fix in Task 3 (niente hardening speculativo).

### Tabella flow (una riga per esecuzione)

| ID | Flow | Build (commit/versione) | Electron | OS / Tester / Data | Profilo + route (partition attesa) | Steps (passi eseguiti) | Partition corretta? (metodo differenziale sopra + osservato) | Completion + redirect-back | Close + focus return sul pane di origine | Esito | Evidenza / note |
|---|---|---|---|---|---|---|---|---|---|---|---|
| FLOW-01 | Google OAuth popup sign-in (popup atteso) | | | | | | | | | NOT RUN | |
| FLOW-02 | Redirect-based sign-in (nessun popup: navigazione/redirect nella stessa pagina→tab) | | | | | | | | | NOT RUN | |
| FLOW-03 | Child popup same-profile (il popup apre a sua volta un child window che si aspetta la stessa sessione) | | | | | | | | | NOT RUN | |

Colonne obbligatorie per riga: partition, completion + redirect-back, close + focus return, esito (`PASS`/`FAIL`/`NOT RUN` da compilare a mano), build/Electron versions, steps.

### Righe failure-path (una per combinazione flow × failure)

| ID | Flow | Failure path | Steps per indurre il caso | UI osservata (è azionabile?) | Focus/stato dopo il failure | Esito | Evidenza / note |
|---|---|---|---|---|---|---|---|
| FAIL-01a | FLOW-01 Google OAuth | Popup blocked / deny | | | | NOT RUN | |
| FAIL-01b | FLOW-01 Google OAuth | User-closed popup a metà flow | | | | NOT RUN | |
| FAIL-01c | FLOW-01 Google OAuth | Network error durante il flow | | | | NOT RUN | |
| FAIL-02a | FLOW-02 redirect sign-in | Network error sul redirect | | | | NOT RUN | |
| FAIL-02b | FLOW-02 redirect sign-in | User interrompe/abbandona il redirect a metà | | | | NOT RUN | |
| FAIL-03a | FLOW-03 child same-profile | Child popup blocked/deny | | | | NOT RUN | |
| FAIL-03b | FLOW-03 child same-profile | User-closed child o popup principale a metà | | | | NOT RUN | |
| FAIL-03c | FLOW-03 child same-profile | Network error nel child | | | | NOT RUN | |

Nota statica per il compilatore (non è un esito): su upstream il ramo `deny` della window-open policy restituisce `{ action: "deny" }` senza toast dedicato (`packages/desktop/src/main.ts:308-310`), e alla creazione del popup non risulta un handler esplicito `closed → focus` (`main.ts:330-342` registra policy di navigazione, context-menu e ricorsione della window-open handler). Le righe FAIL-01a/03a e le colonne close+focus servono proprio a riprodurre o escludere questi due casi a runtime; finché non sono compilate, sono `NOT RUN`.

---

## 3. Controlli non-credentialed eseguibili da agente (statici)

Solo letture statiche e test unitario esistente già presente nel repo. Nessun flow con credenziali, nessuna suite browser Electron eseguita in questa passata.

### 3.1 Window-open policy (letta su upstream)

- Decisione pura `decideBrowserWindowOpenRequest`: `packages/desktop/src/features/browser-webviews/window-open.ts:85-111`. Popup reali (conservano `window.opener`, `postMessage`, `window.close()`) per finestre script-opened con feature di popup/geometria o target nominato senza `noopener/noreferrer`, e per ogni open con POST body (`:96-108`, commento a `:102-105`). Gli altri casi diventano workspace-tab con la sola URL (`:110`). URL non http/https/about:blank → `deny` (`:71-83`, `:92-94`).
- Applicazione in main: `installBrowserWindowOpenHandler` a `packages/desktop/src/main.ts:292-343`; `deny` → `{ action: "deny" }` (`:308-310`); `popup` → allow con `overrideBrowserWindowOptions` dalla sessione dell'opener (`:311-315`, opzioni a `:281-290`, con `parent: mainWindow` e `show: true`); `workspace-tab` → evento `BROWSER_NEW_TAB_REQUEST_EVENT` al renderer se l'origine è registrata, altrimenti coda pending (`:318-327`). I popup creati ricevono a loro volta la window-open handler (`did-create-window`, `:330-342`), quindi i child window (FLOW-03) rientrano nella stessa policy.
- Eredità partition: `buildBrowserPopupWebPreferences(openerSession)` in `window-open.ts:170-192` passa la sessione dell'opener tal quale (niente `partition` hardcoded), coerente con il test a `window-open.test.ts:182-192`.
- Focus: il path di focus esistente lato renderer è nel pane (`packages/app/src/desktop/browser/pane/index.electron.tsx:1101-1108`: `webview.focus?.()` + bridge `browser.focus`, handler IPC `paseo:browser:focus` a `main.ts:589-599`). `resident-webviews.ts` non contiene riferimenti a `focus` (0 occorrenze): non esiste un ritorno di focus esplicito alla chiusura del popup — da verificare a runtime con le colonne close+focus della sezione 2, non da correggere in questa passata.

### 3.2 Test esistenti (esiti veri, questa passata)

| Check | Comando / fonte | Esito reale |
|---|---|---|
| Unit test window-open policy | `npx vitest run packages/desktop/src/features/browser-webviews/window-open.test.ts --bail=1` | **19 passed** (1 file, exit 0; log in scratch `browser-audit/phase7/window-open-test.log`). Copre: routing foreground-tab, popup script/named/POST, `noopener`/`noreferrer` → tab, deny su `file://`, pending requests, ereditarietà sessione opener |
| Browser-mode test resident webviews | `packages/app/src/desktop/browser/resident-webviews.browser.test.ts` (esistenza verificata) | **NOT TESTED** in Task 1: suite browser-mode non eseguita in questa passata; resta una verifica di Task 3 solo se un fix verrà introdotto |
| Tipizzazione/lint | — | Non applicabili: nessun file di codice modificato in Task 1 |

---

## 4. Cosa resta

- **Task 2 (umano, Davide o test account):** compilare la sezione 2 — FLOW-01 (Google OAuth), FLOW-02 (redirect sign-in), FLOW-03 (child same-profile) e le righe FAIL-* — con partition verificata via profilo (test differenziale), versioni build/Electron, steps ed evidenze. Finché le righe sono `NOT RUN`, POP-01 non ha evidenza runtime.
- **Task 3 (solo su difetti riprodotti):** eventuali fix minimi nelle seam esistenti (`window-open.ts`/`window-open.test.ts`, `resident-webviews.ts`, handler in `main.ts`) esclusivamente per `FAIL` registrati in sezione 2, con regression test dedicato e ricompilazione della riga. Candidati statici da riprodurre o scartare: feedback UI assente sul ramo `deny`, assenza di handler esplicito di ritorno focus alla chiusura popup.
- **Residuals deferred da chiudere nelle fasi owner:** R-01/R-02 con il merge di #15150 (Phase 1), R-04/R-06 con Phase 3/#15204, R-05 con Phase 4/#15211, R-09 come gate chiavi 9/9 all'ingresso di quelle feature, R-11 come cleanup cosmetico a chiusura fase. Alla chiusura di Phase 7 ogni riga deferred va rispecchiata in STATE.md (Deferred Items) con owner e motivo.
