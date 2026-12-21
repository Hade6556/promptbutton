// PromptButton desktop: a global hotkey summons an always-on-top panel over any app.
// Reads the focused field + a window screenshot, runs the same gap-analysis → questions →
// rewrite pipeline as the extension, and writes the result back into the field.
import Anthropic from '@anthropic-ai/sdk';
import { localFetch, localModelFrom } from './local';
import { app, BrowserWindow, clipboard, dialog, globalShortcut, ipcMain, Menu, nativeImage, powerMonitor, screen, shell, systemPreferences, Tray } from 'electron';
import { hasRequired, openPermissionPane, readPermissions, requestPermission, resetPermission } from './permissions';
import { shortcutKeys, shortcutLabel, shortcutsFor, validShortcut } from './shortcut';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ASK_THRESHOLD, PromptButtonError } from '../src/llm/config';
import { toResult } from '../src/llm/errors';
import { analyzeGaps } from '../src/llm/gapAnalysis';
import { suggestReplies } from '../src/llm/reply';
import { rewritePrompt } from '../src/llm/rewrite';
import { lengthGuide } from '../src/llm/context';
import { KB_VERSION, familyOf, planTechniques } from '../src/llm/kb';
import { discussPrompt } from '../src/llm/discuss';
import { interpretVoice } from '../src/llm/voice';
import { answerBoth } from '../src/llm/compare';
import type { ChatTurn, GapReport, ImproveInput, Result, RewriteOptions, UserAnswer, VoiceContext, VoiceIntent } from '../src/messaging';
import { captureContext, hashDistance, runHelper, type Capture } from './capture';
import { cancelDictation, startDictation, stopDictation } from './dictation';
import { dotEnvPaths, resolveApiKey } from './env';
import { forcePaste, insertText, squash, type InsertResult } from './insert';
import { DEFAULTS, loadSettings, saveSettings } from './settings';
import { appKind, createReceipts, periodCounts, qualifies, summarize, type AppKind, type BlindPick, type Ended, type Produced } from './receipts';
import { createUpdater, type UpdateStatus } from './update';
import type { AccountAction, AccountScreen, AccountView, MoneyBackPeriod, OnboardingStep, PanelState, Permissions, RendererAction, Settings, SetupAction, SetupPane, SetupState } from './shared';

const IS_MAC = process.platform === 'darwin';
/** Bump when first-run setup gains a step that existing users must also see. */
const ONBOARDING_VERSION = 1;
const PASTE_KEYS = IS_MAC ? '⌘V' : 'Ctrl+V';
const PANEL_WIDTH = 600;
const PANEL_HEIGHT = 56; // the bare box; the renderer asks for more as content appears
const PANEL_MAX_HEIGHT = 760;
// With Dash on the desktop the box is a small thought beside it, not a bar across the screen.
const PET_PANEL_WIDTH = 340;
const PET_PANEL_MAX_HEIGHT = 380;
/** A blind comparison shows two answers side by side, so the box is wide and tall while it runs, wherever it is. */
const COMPARE_HEIGHT = 640;

let win: BrowserWindow | null = null;
let tray: Tray | null = null;
let settings = { ...DEFAULTS };
/** The shortcut as people see it: "⌥⇧P (or ⌥⌘P)", or the one they chose. */
const hotkeyLabel = () => shortcutLabel(settings.shortcut);
let state: PanelState = { phase: 'hidden', hotkey: hotkeyLabel() };
let busy = false;
/** Incremented on every trigger/close so results from a cancelled run are ignored. */
let runId = 0;
const stale = (id: number) => id !== runId;
interface Run {
  capture: Capture;
  input: ImproveInput;
  report: GapReport | null;
  text: string;
  answers: UserAnswer[];
  /** The chat about the prompt on screen, oldest turn first. */
  chat?: ChatTurn[];
  /** The message the editor argued against, kept for "Change it anyway". */
  contested?: string;
  /** The knowledge-base techniques this rewrite used, and the one left out to measure it. Ids only. */
  kb?: RunTechniques;
  /** What the box showed for this run (for Results, and for a result shown again from the cache), and how many questions it asked. */
  produced?: Produced;
  asked?: number;
}
interface RunTechniques {
  techniques: string[];
  heldOut: string | null;
  domain: string;
  scale: string;
  family: string;
}
let current: Run | null = null;
let lastInsert: { capture: Capture; original: string; text: string; kb?: RunTechniques; at: number; undone?: boolean; id?: string } | null = null;

/**
 * The last prompt First Try wrote that went into an app: what the "better answer?" question is about.
 * Kept apart from lastInsert, so inserting a suggested reply afterwards does not take the question away.
 */
let lastPrompt: {
  /** The run's id in the Results file, and the separate id its shared reports carry. */
  id: string;
  reportId: string;
  kind: AppKind;
  app: string;
  kb?: RunTechniques;
  at: number;
  rated?: boolean;
  undone?: boolean;
} | null = null;

/** A prompt put into an app can be rated once, until this long after. The menus offer it for that long. */
const RATE_FOR_MS = 24 * 60 * 60_000;
let rateMenuTimer: NodeJS.Timeout | undefined;

/**
 * The last prompt can be rated: not yet rated or undone, recent, and the answer goes somewhere (the Results
 * file, or a shared report). With both switched off there is nothing to ask for.
 */
function rateable(): boolean {
  if (!lastPrompt || lastPrompt.rated || lastPrompt.undone) return false;
  if (!settings.keepReceipts && !(sharesOutcomes() && lastPrompt.kb)) return false;
  return Date.now() - lastPrompt.at < RATE_FOR_MS;
}

/** The box asks on the next press between 20 seconds and 30 minutes after an insert: long enough for an answer to arrive, short enough to remember it. The menus ask any time within RATE_FOR_MS. */
function ratingDue(): boolean {
  if (!rateable()) return false;
  const age = Date.now() - lastPrompt!.at;
  return age > 20_000 && age < 30 * 60_000;
}

// ── Results ─────────────────────────────────────────────────────────────────────────────────────
// Each press is one run: opened when the shortcut is pressed, closed when the box closes or the prompt
// goes into the app, then written as one line to a file on this Mac (receipts.ts). An undo or an answer
// to "better answer?" is added later under the same id. The Results pane in Settings counts from it.
// Nothing in it is text the user wrote, and it is never sent anywhere.

const receipts = createReceipts(() => path.join(app.getPath('userData'), 'receipts.jsonl'));

interface OpenRun {
  /** The run's id in the Results file on this Mac. */
  id: string;
  /** A second random id, used only in shared reports and never written to the file, so the file cannot be matched to the server's rows. */
  reportId: string;
  at: string;
  app: string;
  kind: AppKind;
  produced: Produced;
  asked: number;
  changes: number;
  /** Set by an insert, a copy or a press that stopped early; otherwise worked out when the box closes. */
  ended?: Ended;
  /** It showed a result from the cache and has not written a new one. */
  reopened?: boolean;
  kb?: RunTechniques;
}
let openRun: OpenRun | null = null;

/**
 * A press: closes the run before it, if any, and opens a new one. "Scan again" (`fresh`) is the same
 * press, so it keeps the open run and starts its result over. `reopened` shows a cached result again.
 */
/**
 * The app's name as the Results file keeps it. On Windows some apps report their window title as their name
 * ("Shopping list - OneNote"); only the app's part after the last " - " is kept, so a title never gets in.
 */
function appLabel(capture: Capture): string {
  if (IS_MAC || !capture.appName.includes(' - ')) return capture.appName;
  return capture.appName.split(' - ').pop()!.trim() || 'Unknown app';
}

function startRun(capture: Capture, options: { reopened?: boolean; fresh?: boolean } = {}): OpenRun {
  const app = appLabel(capture), kind = appKind(capture.appName, capture.bundleId);
  if (options.fresh && openRun) {
    Object.assign(openRun, { app, kind, produced: 'nothing' as Produced, asked: 0, kb: undefined, ended: undefined, reopened: undefined });
    return openRun;
  }
  endRun();
  openRun = { id: randomUUID(), reportId: randomUUID(), at: new Date().toISOString(), app, kind, produced: 'nothing', asked: 0, changes: 0, ...(options.reopened ? { reopened: true } : {}) };
  return openRun;
}

/** What the box shows now is this run's result. A prompt written during this run makes it a new result, even if the run began by showing a cached one. */
function produced(what: Produced, kb?: RunTechniques, wrote = false) {
  if (current) current.produced = what;
  if (!openRun) return;
  openRun.produced = what;
  openRun.kb = kb;
  if (wrote) openRun.reopened = undefined;
}

/** Writes a run that was taken off `openRun` (an insert in progress) once it has ended. */
function writeRun(run: OpenRun, ended: Ended) {
  if (ended === 'dismissed' && run.produced === 'prompt' && !run.reopened) reportOutcome('dismissed', run.kb, run);
  if (!settings.keepReceipts) return;
  receipts.add({
    v: 1,
    t: 'run',
    id: run.id,
    at: run.at,
    app: run.app,
    kind: run.kind,
    produced: run.produced,
    asked: run.asked,
    changes: run.changes,
    ended,
    ...(run.reopened ? { reopened: true } : {}),
    ...(run.kb ? { techniques: run.kb.techniques, heldOut: run.kb.heldOut } : {}),
  });
  refreshResults();
}

const endedBy = (result: InsertResult): Ended => (result.outcome === 'replaced' || result.outcome === 'pasted' ? 'inserted' : result.outcome === 'unverified' ? 'pasted' : 'copied');

/** The box closed: write the run down, and tell the server a shown prompt went unused (when the user shares results). */
function endRun() {
  const run = openRun;
  if (!run) return;
  openRun = null;
  // A result shown again from the cache was reported when it was first closed, so only a newly written prompt reports 'dismissed' (writeRun).
  writeRun(run, run.ended ?? (state.phase === 'error' ? 'error' : run.produced === 'nothing' ? 'cancelled' : 'dismissed'));
}

/** The Results pane, when it is open, shows the new numbers. */
function refreshResults() {
  if (setupWin && setup.view === 'settings' && setup.pane === 'results') pushSetup();
}

/** The answer to "did the last prompt get you a better answer?", from the box or a menu. */
function rateLast(better: boolean) {
  if (!lastPrompt || lastPrompt.rated || lastPrompt.undone) return;
  lastPrompt.rated = true;
  reportOutcome(better ? 'rated_up' : 'rated_down', lastPrompt.kb, lastPrompt);
  if (settings.keepReceipts) receipts.add({ v: 1, t: 'rate', id: lastPrompt.id, at: new Date().toISOString(), better });
  console.log(`[PromptButton] rated the last prompt: ${better ? 'better' : 'not better'}`);
  setState({});
  buildTray();
  refreshResults();
}

// ── Blind comparison ("try both") ───────────────────────────────────────────────────────────────
// After a full prompt, the same model answers the user's own draft and First Try's prompt (src/llm/compare.ts).
// The two answers are shown without labels, in an order chosen at random here; which one belongs to the
// draft stays in this process until the user has picked. Then it is revealed, written to Results, and
// (when the user shares results) reported as one of three signals with no text.

/** The first few full prompts explain the comparison; after that it is just offered. */
const BLIND_INTROS = 3;
let compareRun: { draftIs: 0 | 1; controller: AbortController; my: number } | null = null;

/** Offered for full prompts written from a request or brain dump: a follow-up such as "make it shorter" has no answer of its own to compare. */
function blindOffer(full: boolean): 'intro' | 'quiet' | null {
  const mode = current?.report?.mode;
  if (!full || !current?.input.draft.trim() || (mode && mode !== 'request' && mode !== 'brain_dump')) return null;
  if (settings.blindIntros >= BLIND_INTROS) return 'quiet';
  settings = { ...settings, blindIntros: settings.blindIntros + 1 };
  saveSettings(settings);
  return 'intro';
}

function stopCompare() {
  compareRun?.controller.abort();
  compareRun = null;
}

async function compareBlind() {
  if (!current || state.phase !== 'done' || !current.text || busy || state.compare) return;
  const run = current;
  const my = runId;
  const draftIs: 0 | 1 = Math.random() < 0.5 ? 0 : 1;
  const controller = new AbortController();
  compareRun = { draftIs, controller, my };
  const answers: [string, string] = ['', ''];
  setState({ compare: { status: 'loading', answers: ['', ''], cut: [false, false] } });
  showPanel(true);
  console.log('[PromptButton] blind comparison: asking for both answers');
  let last = 0;
  try {
    const both = await answerBoth(client(), run.input.draft, run.text, draftIs, (slot, delta) => {
      if (stale(my) || compareRun?.controller !== controller) return;
      answers[slot] += delta;
      // Streamed into both columns at once; at most a few screen updates a second.
      const now = Date.now();
      if (now - last > 120) {
        last = now;
        setState({ compare: { status: 'loading', answers: [...answers] as [string, string], cut: [false, false] } });
      }
    }, controller.signal);
    if (stale(my) || compareRun?.controller !== controller) return;
    setState({ compare: { status: 'ready', answers: [both[0].text, both[1].text], cut: [both[0].cut, both[1].cut] } });
    showPanel(true);
  } catch (error) {
    if (stale(my) || compareRun?.controller !== controller) return;
    compareRun = null;
    const result = toResult<never>(error);
    // Sign-in and allowance problems go to the account screen, as for any other call.
    if (!result.ok && (result.code === 'no_api_key' || result.code === 'auth' || result.code === 'limit')) return fail(error);
    setState({ compare: { status: 'error', answers: ['', ''], cut: [false, false], error: result.ok ? 'Something went wrong.' : result.error } });
    showPanel(true);
  }
}

function pickBlind(choice: 0 | 1 | 'same') {
  const compare = state.compare;
  if (!compareRun || !compare || compare.status !== 'ready') return;
  const { draftIs } = compareRun;
  compareRun = null;
  const result: BlindPick = choice === 'same' ? 'same' : choice === draftIs ? 'original' : 'rewrite';
  console.log(`[PromptButton] blind comparison: picked ${result}`);
  if (openRun && settings.keepReceipts) receipts.add({ v: 1, t: 'blind', id: openRun.id, at: new Date().toISOString(), pick: result });
  reportOutcome(`blind_${result}`, current?.kb, openRun);
  setState({ compare: { ...compare, status: 'revealed', picked: choice, draftIs, result } });
  refreshResults();
}

/**
 * The rating in the menu bar menu and Dash's menu, as one submenu after the commands, so the menus keep
 * their order: there whenever the last prompt can be rated.
 */
function rateMenuItems(): Electron.MenuItemConstructorOptions[] {
  if (!rateable()) return [];
  return [
    {
      label: `Rate the last prompt in ${lastPrompt!.app}`,
      submenu: [
        { label: 'It got me a better answer', click: () => rateLast(true) },
        { label: 'It did not help', click: () => rateLast(false) },
      ],
    },
  ];
}
let noticeTimer: NodeJS.Timeout | undefined;

/** The last finished run, so re-opening on unchanged input costs no tokens. */
const CACHE_TTL_MS = 10 * 60 * 1000;
/** Within this window after a real scan, an empty-field reopen reuses the result even if the screen moved (streaming, scrolling). */
const CACHE_GRACE_MS = 90 * 1000;
const HASH_TOLERANCE_BITS = 12; // of 256: caret blinks and hover states pass, new text does not
let lastRun: { key: string; hash: string | null; at: number; snapshot: PanelState; current: Run } | null = null;

function fingerprint(capture: Capture): string {
  return `${capture.bundleId || capture.appName}|${capture.pid}|${capture.source}|${capture.draft}`;
}

function rememberRun() {
  if (!current) return;
  if (state.phase !== 'asking' && state.phase !== 'done' && state.phase !== 'replies' && state.phase !== 'ready') return;
  lastRun = { key: fingerprint(current.capture), hash: current.capture.screenshotHash, at: Date.now(), snapshot: { ...state }, current };
}

function cachedRun(capture: Capture): typeof lastRun {
  if (!lastRun) return null;
  const elapsed = Date.now() - lastRun.at;
  if (elapsed > CACHE_TTL_MS) {
    console.log(`[PromptButton] cache miss: last run ${Math.round(elapsed / 1000)}s ago (ttl ${CACHE_TTL_MS / 1000}s)`);
    return null;
  }
  if (lastRun.key !== fingerprint(capture)) {
    console.log(`[PromptButton] cache miss: input changed (${lastRun.current.capture.source}/${lastRun.current.capture.draft.length} chars → ${capture.source}/${capture.draft.length} chars)`);
    return null;
  }
  // With a draft, the text is the input. With an empty field, the screen is — but a chat that is
  // still streaming or was scrolled is not "new input", so a short grace window ignores pixels.
  if (capture.source === 'none' && elapsed > CACHE_GRACE_MS) {
    const distance = lastRun.hash && capture.screenshotHash ? hashDistance(lastRun.hash, capture.screenshotHash) : Number.POSITIVE_INFINITY;
    if (distance > HASH_TOLERANCE_BITS) {
      console.log(`[PromptButton] cache miss: screen changed (hash distance ${distance} > ${HASH_TOLERANCE_BITS}, ${Math.round(elapsed / 1000)}s since scan)`);
      return null;
    }
  }
  return lastRun;
}

function setState(patch: Partial<PanelState>) {
  const previous = state.phase;
  state = { ...state, ...patch, hotkey: hotkeyLabel(), rate: ratingDue(), pet: petBody() !== null };
  if (state.phase !== previous) {
    const detail =
      state.phase === 'asking' && state.report
        ? ` ambiguity=${state.report.ambiguity.toFixed(2)} questions=${state.report.questions.length}`
        : state.phase === 'done'
          ? ` chars=${state.text?.length ?? 0}`
          : state.phase === 'error' || state.phase === 'notice'
            ? ` ${state.error ?? state.notice ?? ''}`
            : '';
    console.log(`[PromptButton] ${previous} → ${state.phase}${detail}`);
  }
  win?.webContents.send('pb:state', state);
  if (state.phase === 'hidden') petMood(restingMood());
  if (trayMode() !== trayModeShown) updateTrayIcon();
}

let resumeAfterSettings = false;

/** The account server. PMP_API_BASE points a development build at a local one. */
const API_BASE = (process.env.PMP_API_BASE ?? 'https://firstry.ai/api').replace(/\/$/, '');

function client(): Anthropic {
  // In order: an own key saved in the app, the signed-in account, then a developer's env or .env key.
  const localModel = localModelFrom(settings.apiKey);
  if (localModel) {
    console.log(`[PromptButton] using local model ${localModel} via Ollama`);
    return new Anthropic({ apiKey: 'local', baseURL: 'http://127.0.0.1:11434', fetch: localFetch(localModel), maxRetries: 0, timeout: 300_000 });
  }
  if (settings.apiKey) {
    console.log('[PromptButton] using the saved own API key');
    return new Anthropic({ apiKey: settings.apiKey, maxRetries: 1, timeout: 60_000 });
  }
  if (settings.account) {
    console.log('[PromptButton] using the account server');
    return new Anthropic({ apiKey: null, authToken: settings.account.token, baseURL: API_BASE, maxRetries: 1, timeout: 60_000 });
  }
  const { key, source } = resolveApiKey(null);
  if (key) {
    console.log(`[PromptButton] using API key from ${source}`);
    return new Anthropic({ apiKey: key, maxRetries: 1, timeout: 60_000 });
  }
  throw new PromptButtonError('no_api_key', 'Sign in to start.');
}

// ---- Account: sign-in with an emailed code, plan and usage, Stripe checkout and portal ----

let accountScreen: AccountScreen = { mode: 'signin' };
let accountView: AccountView | null = null;
let checkoutPoll: ReturnType<typeof setInterval> | undefined;

class SessionEnded extends Error {}
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The panel learns whether a key or session exists, never the key or the token. */
function publicSettings(): Settings {
  return { ...settings, apiKey: settings.apiKey ? 'saved' : null, account: settings.account ? { email: settings.account.email, token: '' } : null };
}

/** The screen as it should look now: signed-in users always land on their account. */
function currentScreen(): AccountScreen {
  if (accountScreen.mode !== 'ownKey') {
    if (settings.account) accountScreen = { ...accountScreen, mode: 'account', email: settings.account.email };
    else if (accountScreen.mode === 'account') accountScreen = { mode: 'signin' };
  }
  return { ...accountScreen, account: accountView, hasOwnKey: Boolean(settings.apiKey) };
}

/** Where account screens render: the panel (inline, mid-run) or the settings window that sent the action. */
let accountSurface: 'panel' | 'window' = 'panel';

function showAccount(error?: string, patch: Partial<AccountScreen> = {}) {
  accountScreen = { ...accountScreen, ...patch };
  if (accountSurface === 'window' && setupWin) {
    setup.accountError = error;
    pushSetup();
    return;
  }
  setState({ phase: 'settings', settings: publicSettings(), accountScreen: currentScreen(), error });
  showPanel(true);
  pushSetup();
}

async function accountApi<T>(path: string, options: { method?: 'GET' | 'POST'; body?: unknown; auth?: boolean } = {}): Promise<T> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (options.auth && settings.account) headers.authorization = `Bearer ${settings.account.token}`;
  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}`, {
      method: options.method ?? 'POST',
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new Error('Could not reach First Try. Check your connection and try again.');
  }
  const data = (await res.json().catch(() => ({}))) as { error?: string };
  if (res.status === 401 && options.auth) throw new SessionEnded('Your session ended. Sign in again.');
  if (!res.ok) throw new Error(data.error ?? `The server answered ${res.status}.`);
  return data as T;
}

function forgetAccount() {
  settings = { ...settings, account: null };
  saveSettings(settings);
  accountView = null;
  clearInterval(checkoutPoll);
}

async function refreshAccount(): Promise<AccountView | null> {
  if (!settings.account) return null;
  try {
    accountView = (await accountApi<{ account: AccountView }>('/account', { method: 'GET', auth: true })).account;
  } catch (error) {
    if (error instanceof SessionEnded) forgetAccount();
    else console.warn('[PromptButton] account refresh failed:', message(error));
  }
  if (state.phase === 'settings') setState({ settings: publicSettings(), accountScreen: currentScreen() });
  pushSetup();
  return accountView;
}

/** After Checkout opens in the browser, the webhook upgrades the account; notice it within seconds. */
function watchForUpgrade() {
  clearInterval(checkoutPoll);
  const until = Date.now() + 15 * 60_000;
  checkoutPoll = setInterval(async () => {
    const view = await refreshAccount();
    if (view?.plan === 'pro') {
      clearInterval(checkoutPoll);
      if (state.phase === 'settings' || setupWin) showAccount(undefined, { note: 'You are on Pro now. Thank you!' });
    } else if (Date.now() > until || !settings.account) clearInterval(checkoutPoll);
  }, 4000);
}

async function accountAction(action: AccountAction) {
  switch (action.type) {
    case 'requestCode': {
      const email = action.email.trim();
      showAccount(undefined, { working: true, note: undefined });
      try {
        await accountApi('/auth/code', { body: { email } });
        showAccount(undefined, { mode: 'code', email, working: false });
      } catch (error) {
        showAccount(message(error), { working: false });
      }
      return;
    }
    case 'verifyCode': {
      const email = accountScreen.email ?? '';
      showAccount(undefined, { working: true });
      try {
        const data = await accountApi<{ token: string; account: AccountView }>('/auth/verify', { body: { email, code: action.code } });
        settings = { ...settings, account: { email, token: data.token } };
        saveSettings(settings);
        accountView = data.account;
        accountScreen = { mode: 'account', email };
        console.log('[PromptButton] signed in');
        if (accountSurface === 'panel' && resumeAfterSettings && current) {
          resumeAfterSettings = false;
          return analyzeAndContinue();
        }
        showAccount(undefined, { working: false });
      } catch (error) {
        showAccount(message(error), { working: false });
      }
      return;
    }
    case 'changeEmail':
      return showAccount(undefined, { mode: 'signin', email: undefined, working: false });
    case 'signOut':
      await accountApi('/auth/signout', { auth: true }).catch(() => {});
      forgetAccount();
      accountScreen = { mode: 'signin' };
      return showAccount();
    case 'upgrade':
    case 'manageBilling': {
      showAccount(undefined, { working: true, note: undefined });
      try {
        const { url } = await accountApi<{ url: string }>(action.type === 'upgrade' ? '/billing/checkout' : '/billing/portal', { auth: true });
        await shell.openExternal(url);
        showAccount(undefined, {
          working: false,
          note: action.type === 'upgrade' ? 'Finish checkout in your browser. This updates by itself when it is done.' : 'Your subscription opened in the browser.',
        });
        if (action.type === 'upgrade') watchForUpgrade();
      } catch (error) {
        if (error instanceof SessionEnded) forgetAccount();
        showAccount(message(error), { working: false });
      }
      return;
    }
    case 'ownKeyMode':
      return showAccount(undefined, { mode: action.on ? 'ownKey' : settings.account ? 'account' : 'signin', note: undefined });
    case 'saveOwnKey':
      settings = { ...settings, apiKey: action.key };
      saveSettings(settings);
      if (accountSurface === 'panel' && action.key && resumeAfterSettings && current) {
        resumeAfterSettings = false;
        return analyzeAndContinue();
      }
      if (accountSurface === 'window') return showAccount(undefined, action.key ? { note: undefined } : { mode: settings.account ? 'account' : 'signin' });
      return action.key ? hidePanel() : showAccount(undefined, { mode: settings.account ? 'account' : 'signin' });
  }
}

function createWindow() {
  win = new BrowserWindow({
    width: PANEL_WIDTH,
    height: PANEL_HEIGHT,
    show: false,
    frame: false,
    transparent: true,
    // macOS: real material (NSVisualEffectView HUD) behind the box instead of painted glass: it blurs
    // whatever app is underneath and honours Reduce Transparency on its own. The system draws the
    // window shadow and corner radius, so the renderer paints only a translucent fill and a hairline.
    // Windows has no blur behind transparent windows, so the renderer paints a solid fill there.
    ...(IS_MAC ? { vibrancy: 'hud' as const, visualEffectState: 'active' as const, roundedCorners: true } : {}),
    hasShadow: true,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    // macOS panel windows float over full-screen apps and take key focus without activating the whole app.
    ...(IS_MAC ? { type: 'panel' } : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setVisibleOnAllWorkspaces(true, FLOAT_EVERYWHERE);
  win.setContentProtection(settings.hideFromCapture);
  void win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  const created = win;
  // Only the current window may clear the reference: a late event from a rebuilt one must not orphan its replacement.
  created.on('closed', () => {
    if (win === created) win = null;
  });
  // A panel window never makes the app active, so the menu's ⌘C/⌘V/⌘X/⌘A/⌘Z never fire. Do them here
  // (Ctrl on Windows, where the same handler also copies the shown result when nothing is selected).
  const contents = win.webContents;
  contents.on('before-input-event', (event, input) => {
    const primary = IS_MAC ? input.meta && !input.control : input.control && !input.meta;
    if (input.type !== 'keyDown' || !primary || input.alt) return;
    const key = input.key.toLowerCase();
    if (key === 'c' && !input.shift) {
      event.preventDefault();
      void contents.executeJavaScript('String(window.getSelection() || "")').then((selected: string) => {
        if (selected) return contents.copy();
        // Nothing selected: copy what the panel is showing.
        const shown = state.phase === 'error' ? state.error : state.phase === 'done' ? current?.text : '';
        if (shown) void clipboard.writeText(shown);
        if (shown && state.phase === 'done' && openRun) openRun.ended = 'copied';
      });
    } else if (key === 'v' && !input.shift) { event.preventDefault(); contents.paste(); }
    else if (key === 'x' && !input.shift) { event.preventDefault(); contents.cut(); }
    else if (key === 'a' && !input.shift) { event.preventDefault(); contents.selectAll(); }
    else if (key === 'z') { event.preventDefault(); if (input.shift) contents.redo(); else contents.undo(); }
  });
}

/** The box rests a little below the menu bar — about an eighth of the way down the screen — centred, and grows downward. */
const PANEL_TOP_RATIO = 0.12;
const PANEL_MARGIN = 16;
const within = (value: number, low: number, high: number) => Math.min(Math.max(value, low), Math.max(low, high));

function panelOrigin(display: Electron.Display) {
  const { x, y, width, height } = display.workArea;
  return { x: Math.round(x + (width - PANEL_WIDTH) / 2), y: Math.round(y + height * PANEL_TOP_RATIO) };
}

/**
 * With Dash on screen the box opens beside it, like a thought: on the side of Dash that has more room,
 * its corner tucked just inside Dash's, and it grows away from Dash. Near a screen edge it slides back
 * along Dash, never off the screen.
 */
function besidePet(height: number): Electron.Rectangle | null {
  const body = petBody();
  if (!body) return null;
  const width = state.compare ? PANEL_WIDTH : PET_PANEL_WIDTH;
  const area = screen.getDisplayMatching(body).workArea;
  const leftOfDash = body.x + body.width / 2 >= area.x + area.width / 2;
  const aboveDash = body.y + body.height / 2 >= area.y + area.height / 2;
  const x = leftOfDash ? body.x + 6 - width : body.x + body.width - 6;
  const y = aboveDash ? body.y + 12 - height : body.y + body.height - 12;
  return {
    x: Math.round(within(x, area.x + PANEL_MARGIN, area.x + area.width - PANEL_MARGIN - width)),
    y: Math.round(within(y, area.y + PANEL_MARGIN, area.y + area.height - PANEL_MARGIN - height)),
    width,
    height,
  };
}

function positionPanel() {
  if (!win) return;
  const [, height = PANEL_HEIGHT] = win.getSize();
  const beside = besidePet(height);
  if (beside) return win.setBounds(beside, false);
  const origin = panelOrigin(screen.getDisplayNearestPoint(screen.getCursorScreenPoint()));
  win.setBounds({ x: origin.x, y: origin.y, width: PANEL_WIDTH, height }, false);
}

/**
 * The renderer reports its content height; keep the window exactly that tall. The box stays anchored at
 * its resting position and grows downward; if it would run off the bottom it slides up, never above the
 * top margin. Beside Dash it is anchored to Dash instead (besidePet).
 */
function fitPanel(height: number) {
  if (!win) return;
  const body = petBody();
  if (body) {
    const area = screen.getDisplayMatching(body).workArea;
    const next = Math.max(PANEL_HEIGHT, Math.min(state.compare ? COMPARE_HEIGHT : PET_PANEL_MAX_HEIGHT, area.height - 2 * PANEL_MARGIN, Math.ceil(height)));
    const beside = besidePet(next)!;
    const now = win.getBounds();
    if (now.x !== beside.x || now.y !== beside.y || now.width !== beside.width || now.height !== beside.height) win.setBounds(beside, false);
    return;
  }
  const [x = 0, currentY = 0] = win.getPosition();
  const display = screen.getDisplayNearestPoint({ x: x + PANEL_WIDTH / 2, y: currentY });
  const area = display.workArea;
  const resting = panelOrigin(display).y;
  const next = Math.max(PANEL_HEIGHT, Math.min(PANEL_MAX_HEIGHT, area.height - 2 * PANEL_MARGIN, Math.ceil(height)));
  const bottomLimit = area.y + area.height - PANEL_MARGIN;
  const y = Math.max(area.y + PANEL_MARGIN, Math.min(resting, bottomLimit - next));
  const [, currentHeight] = win.getSize();
  if (next !== currentHeight || y !== currentY) win.setBounds({ x, y, width: PANEL_WIDTH, height: next }, false);
}

// ── Dash on the desktop ────────────────────────────────────────────────────────────────────────────
// A small window of its own that is always there: Dash in 3D, turning towards the pointer. A click on it
// is the shortcut. It can be dragged anywhere and stays where it is put. The window never takes the
// keyboard, so the field being improved keeps its focus, and everything around Dash's body lets clicks
// through to the app underneath. macOS only for now.

const PET_WINDOW = 176; // room around the body for a hop, a swing and the two drops
const PET_BODY = { width: 72, height: 67 };
const PET_PAD = { x: (PET_WINDOW - PET_BODY.width) / 2, y: Math.round((PET_WINDOW - PET_BODY.height) / 2) };
let petWin: BrowserWindow | null = null;
let petCursorTimer: NodeJS.Timeout | undefined;
let petBackTimer: NodeJS.Timeout | undefined;
let petDrag: { offsetX: number; offsetY: number; startX: number; startY: number; lastX: number; lastY: number; moved: boolean; since: number; timer: NodeJS.Timeout } | null = null;
let lastCursor = '';

/** Where Dash's body is on screen, or null when Dash is not showing. */
function petBody(): Electron.Rectangle | null {
  if (!petWin || petWin.isDestroyed() || !petWin.isVisible()) return null;
  const [x = 0, y = 0] = petWin.getPosition();
  return { x: x + PET_PAD.x, y: y + PET_PAD.y, ...PET_BODY };
}
const restingMood = () => (hasRequired(permissions) ? 'idle' : 'asleep'); // asleep: it cannot work yet
function petMood(mood: string) {
  if (petWin && !petWin.isDestroyed()) petWin.webContents.send('pb:pet:mood', mood);
}
/** The body's top-left corner, kept inside the screen it is on. */
function petSpot(wanted: { x: number; y: number } | null): { x: number; y: number } {
  const home = screen.getPrimaryDisplay().workArea;
  const spot = wanted ?? { x: home.x + home.width - 16 - PET_BODY.width, y: home.y + home.height - 16 - PET_BODY.height };
  const area = screen.getDisplayNearestPoint({ x: Math.round(spot.x + PET_BODY.width / 2), y: Math.round(spot.y + PET_BODY.height / 2) }).workArea;
  return {
    x: Math.round(within(spot.x, area.x + 4, area.x + area.width - 4 - PET_BODY.width)),
    y: Math.round(within(spot.y, area.y + 4, area.y + area.height - 4 - PET_BODY.height)),
  };
}
function movePet(spot: { x: number; y: number }) {
  petWin?.setBounds({ x: spot.x - PET_PAD.x, y: spot.y - PET_PAD.y, width: PET_WINDOW, height: PET_WINDOW }, false);
}

function createPet() {
  if (!IS_MAC || !settings.showPet || petWin) return;
  const spot = petSpot(settings.pet);
  petWin = new BrowserWindow({
    x: spot.x - PET_PAD.x,
    y: spot.y - PET_PAD.y,
    width: PET_WINDOW,
    height: PET_WINDOW,
    show: false,
    frame: false,
    transparent: true,
    hasShadow: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    focusable: false, // a click on Dash must not take the keyboard from the field being improved
    alwaysOnTop: true,
    type: 'panel',
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  const created = petWin;
  created.setAlwaysOnTop(true, 'floating'); // under the box, over ordinary windows
  created.setVisibleOnAllWorkspaces(true, FLOAT_EVERYWHERE);
  created.setContentProtection(settings.hideFromCapture);
  created.setIgnoreMouseEvents(true, { forward: true });
  // FIRSTTRY_IDLE_SPEED=10 makes Dash get sleepy ten times sooner, for trying its idle behaviour (see pet.tsx).
  const idleSpeed = process.env.FIRSTTRY_IDLE_SPEED;
  void created.loadFile(path.join(__dirname, 'renderer', 'index.html'), { hash: 'pet', ...(idleSpeed ? { query: { idle: idleSpeed } } : {}) });
  created.webContents.once('did-finish-load', () => {
    if (petWin !== created) return;
    created.showInactive();
    console.log(`[PromptButton] Dash is on the desktop at ${spot.x},${spot.y}`);
    petMood(state.phase === 'hidden' ? restingMood() : 'thinking');
    setState({});
  });
  created.on('closed', () => {
    if (petWin === created) petWin = null;
  });
  // Dash looks at the pointer wherever it is, so the pointer is read here: the window only hears about
  // the mouse while it is over the window.
  clearInterval(petCursorTimer);
  petCursorTimer = setInterval(() => {
    const body = petBody();
    if (!body || petDrag?.moved) return;
    const point = screen.getCursorScreenPoint();
    const size = screen.getDisplayNearestPoint(point).size;
    const x = (point.x - (body.x + body.width / 2)) / size.width, y = (point.y - (body.y + body.height / 2)) / size.height;
    const key = `${x.toFixed(3)},${y.toFixed(3)}`;
    if (key === lastCursor) return;
    lastCursor = key;
    petWin?.webContents.send('pb:pet:cursor', { x, y });
  }, 33);
}
function destroyPet() {
  clearInterval(petCursorTimer);
  clearTimeout(petBackTimer);
  endPetDrag(false);
  petWin?.destroy();
  petWin = null;
}
/** After a wake, an unlock or a display change the window can lose its place above other apps, as the box can. */
function rebuildPet() {
  if (!petWin) return;
  const shown = petWin.isVisible();
  destroyPet();
  if (shown) createPet();
}
function showPet() {
  clearTimeout(petBackTimer);
  if (!petWin) return createPet();
  if (!petWin.isVisible()) {
    petWin.showInactive();
    setState({});
  }
}
/** Out of the way for an hour, or until the shortcut is pressed (no timer). */
function hidePet(forMs?: number) {
  clearTimeout(petBackTimer);
  petWin?.hide();
  setState({});
  if (state.phase !== 'hidden') positionPanel();
  if (forMs) petBackTimer = setTimeout(showPet, forMs);
}
function setShowPet(on: boolean) {
  settings = { ...settings, showPet: on };
  saveSettings(settings);
  if (on) createPet();
  else destroyPet();
  setState({});
  if (state.phase !== 'hidden') positionPanel();
  buildTray();
}

/** Mouse down on Dash: a press that travels less than 5 px is a click, anything more moves Dash. */
function startPetDrag() {
  if (!petWin || petDrag) return;
  const point = screen.getCursorScreenPoint();
  const [x = 0, y = 0] = petWin.getPosition();
  const timer = setInterval(() => {
    const drag = petDrag;
    if (!drag || !petWin) return;
    if (Date.now() - drag.since > 60_000) return endPetDrag(false); // the mouse-up never arrived
    const now = screen.getCursorScreenPoint();
    if (!drag.moved && Math.hypot(now.x - drag.startX, now.y - drag.startY) < 5) return;
    drag.moved = true;
    const spot = petSpot({ x: now.x - drag.offsetX + PET_PAD.x, y: now.y - drag.offsetY + PET_PAD.y });
    movePet(spot);
    petWin.webContents.send('pb:pet:motion', { held: true, vx: now.x - drag.lastX, vy: now.y - drag.lastY });
    drag.lastX = now.x;
    drag.lastY = now.y;
    if (state.phase !== 'hidden') positionPanel(); // the thought follows Dash
  }, 16);
  petDrag = { offsetX: point.x - x, offsetY: point.y - y, startX: point.x, startY: point.y, lastX: point.x, lastY: point.y, moved: false, since: Date.now(), timer };
}
function endPetDrag(act: boolean) {
  const drag = petDrag;
  if (!drag) return;
  clearInterval(drag.timer);
  petDrag = null;
  petWin?.webContents.send('pb:pet:motion', { held: false, vx: 0, vy: 0 });
  if (!drag.moved) {
    if (act) void trigger(); // a click on Dash is the shortcut
    return;
  }
  const body = petBody();
  if (body) {
    settings = { ...settings, pet: { x: body.x, y: body.y } };
    saveSettings(settings);
  }
  if (state.phase !== 'hidden') positionPanel();
}
function petMenu() {
  if (!petWin) return;
  const ready = hasRequired(permissions);
  Menu.buildFromTemplate([
    ...updateMenuItems(),
    { label: state.phase === 'hidden' ? `Improve prompt  ${hotkeyLabel()}` : 'Close', enabled: ready || state.phase !== 'hidden', click: () => void trigger() },
    ...rateMenuItems(),
    { type: 'separator' },
    { label: 'Hide for 1 hour', click: () => hidePet(60 * 60_000) },
    { label: 'Hide until I press the shortcut', click: () => hidePet() },
    { label: 'Back to the corner', click: () => { settings = { ...settings, pet: null }; saveSettings(settings); movePet(petSpot(null)); if (state.phase !== 'hidden') positionPanel(); } },
    { type: 'separator' },
    { label: 'Settings…', click: () => openSetup('settings') },
  ]).popup({ window: petWin });
}

/**
 * The window must float over every Space, full-screen apps included. A window that has lived through
 * a sleep/wake or a full-screen Space being torn down can lose that membership (seen on macOS 26: the
 * panel stopped appearing over full-screen VS Code until the app was restarted), so the layering is
 * re-asserted before every show, a hidden window is rebuilt after the Mac wakes or unlocks, and after
 * every show the window server is asked whether the panel really is on top (verifyPanel).
 */
function assertLayering() {
  if (!win) return;
  win.setAlwaysOnTop(true, 'screen-saver');
  if (IS_MAC) win.setVisibleOnAllWorkspaces(true, FLOAT_EVERYWHERE);
}

/**
 * Over every Space and over full-screen apps. Without skipTransformProcessType Electron switches the
 * whole app between a Dock app and a menu-bar app on every call, and "this will hide the window and
 * dock for a short time every time it is called" (Electron docs). This runs before every show, so the
 * panel blinked out mid-run, could come back on a different Space than the app in use (it vanished
 * over full-screen VS Code and reappeared after switching away), and lost the keyboard for a moment,
 * so ↵ did nothing until it had it back. The app is already a menu-bar app (LSUIElement, and
 * app.dock.hide() in development), so there is nothing to switch.
 */
const FLOAT_EVERYWHERE = { visibleOnFullScreen: true, skipTransformProcessType: true } as const;

/** Set when the Mac woke, unlocked or changed displays while the panel was on screen: it is rebuilt the moment it hides. */
let panelStale: string | null = null;

function rebuildHiddenWindow(reason: string) {
  if (!win) return;
  if (win.isVisible()) {
    panelStale = reason;
    return;
  }
  panelStale = null;
  console.log(`[PromptButton] rebuilding the panel window after ${reason}`);
  win.destroy();
  win = null;
  createWindow();
}

/** Every show and hide gets a number, so a check that finishes late can tell it was overtaken. */
let panelSeq = 0;
let showCount = 0;

function present(takeFocus: boolean) {
  if (takeFocus) {
    win!.show();
    // show() on a panel that is already on screen (shown without focus while it worked) does not
    // always make it key; ask for the keyboard outright so ↵ lands in the box.
    win!.focus();
    win!.webContents.focus();
  } else win!.showInactive();
  win!.moveTop();
}

function showPanel(takeFocus: boolean) {
  showPet(); // the shortcut brings a hidden Dash back
  if (!win) createWindow();
  positionPanel();
  assertLayering();
  present(takeFocus);
  if (IS_MAC) void verifyPanel(takeFocus, ++showCount);
}

/** The only way the panel leaves the screen, so a pending check never mistakes "hidden on purpose" for "lost". */
function concealPanel() {
  panelSeq++;
  win?.hide();
  if (panelStale) rebuildHiddenWindow(panelStale);
}

// ── Is the panel really on top? ─────────────────────────────────────────────────────────────────
// AppKit can go on answering "visible, screen-saver level" for a window the window server no longer
// shows above other apps, so asking Electron proves nothing. After every show the window server is
// asked instead; a window that is not on screen at the top level is replaced by a new one.

/** The layer the window server reports for Electron's 'screen-saver' level. */
const PANEL_LAYER = 1000;
interface PanelHealth {
  found: boolean;
  layer: number;
  onscreen: boolean;
  frontPid: number;
}
const onTop = (health: PanelHealth) => health.found && health.onscreen && health.layer === PANEL_LAYER;
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function panelHealth(): Promise<PanelHealth | null> {
  // "window:<CGWindowID>:0": the id the window server knows this window by.
  const id = win?.getMediaSourceId().split(':')[1];
  if (!id) return null;
  try {
    return await runHelper<PanelHealth>(['window', id]);
  } catch {
    return null; // no answer is not evidence of a fault
  }
}

/** Kept on disk because a packaged app has no console: this is the record of what went wrong and when. */
function overlayLog(line: string) {
  console.log(`[PromptButton] overlay: ${line}`);
  try {
    const file = path.join(app.getPath('logs'), 'overlay.log');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (fs.existsSync(file) && fs.statSync(file).size > 512 * 1024) fs.truncateSync(file, 0);
    fs.appendFileSync(file, `${new Date().toISOString()} ${line}\n`);
  } catch {
    // logging must never break a run
  }
}

async function verifyPanel(takeFocus: boolean, n: number, rebuilt = false) {
  const seq = ++panelSeq;
  const overtaken = () => seq !== panelSeq || !win;
  await pause(150); // the window server needs a moment to order the window in
  if (overtaken()) return;
  let health = await panelHealth();
  if (health && !onTop(health)) {
    // Ask twice before replacing a window: one odd sample (mid Space switch) is not a fault.
    await pause(200);
    if (overtaken()) return;
    health = await panelHealth();
  }
  if (overtaken() || !health) return;
  const seen = `layer=${health.layer} onscreen=${health.onscreen} found=${health.found} key=${win!.isFocused()} frontPid=${health.frontPid}`;
  if (onTop(health)) {
    if (rebuilt) overlayLog(`show #${n}: on top again after the rebuild (${seen})`);
    if (takeFocus && !win!.isFocused()) {
      // On top but the keyboard still goes to the app underneath: ask once more, no rebuild needed.
      overlayLog(`show #${n}: on top without the keyboard, asking again (${seen})`);
      win!.focus();
      win!.webContents.focus();
    }
    return;
  }
  if (rebuilt) return overlayLog(`show #${n}: still not on top after a rebuild, leaving it (${seen})`);
  overlayLog(`show #${n}: not on top, rebuilding the window (${seen})`);
  win!.destroy();
  win = null;
  createWindow();
  const fresh = win!;
  // Shown only once its page is loaded, so the replacement never flashes an empty box.
  fresh.webContents.once('did-finish-load', () => {
    if (overtaken() || win !== fresh) return;
    positionPanel();
    present(takeFocus);
    void verifyPanel(takeFocus, n, true);
  });
}

function hidePanel() {
  endRun(); // before the state changes: an error still on screen is how the run ended
  clearTimeout(noticeTimer);
  cancelDictation(); // the mic never stays on behind a closed panel
  voiceSnapshots = [];
  concealPanel();
  busy = false;
  runId++; // anything still in flight belongs to a closed run
  stopCompare();
  setState({ phase: 'hidden', report: null, text: '', assist: undefined, error: undefined, notice: undefined, offerForcePaste: false, chat: null, talking: false, readyReason: undefined, compare: null, compareOffer: null });
}

function notice(text: string, options: { ttl?: number; offerForcePaste?: boolean } = {}) {
  clearTimeout(noticeTimer);
  setState({ phase: 'notice', notice: text, offerForcePaste: options.offerForcePaste ?? false });
  showPanel(false);
  if (options.ttl) noticeTimer = setTimeout(hidePanel, options.ttl);
}

/**
 * Without Accessibility the app can neither read the field nor write into it. Close the panel and open
 * the permissions screen, which shows live status and the way back: first-run setup if it never
 * finished, otherwise Settings → Permissions with a note that access was lost.
 */
function needAccessibility() {
  hidePanel();
  if (settings.onboarded < ONBOARDING_VERSION) openSetup('onboarding', { step: 'permissions' });
  else openSetup('settings', { pane: 'permissions', revoked: true });
}

function fail(error: unknown) {
  accountSurface = 'panel';
  const raw = error instanceof Error ? error.message : String(error);
  if (/accessibility_not_trusted|not allowed to send keystrokes|not allowed assistive access|\(1002\)|\(-25211\)|\(-1719\)/i.test(raw)) return needAccessibility();
  const result = toResult<never>(error);
  busy = false;
  if (!result.ok) {
    if (openRun && (result.code === 'auth' || result.code === 'limit')) openRun.ended = 'error';
    if (result.code === 'no_api_key' || result.code === 'auth') {
      resumeAfterSettings = current !== null; // continue the run once signed in or a key is saved
      if (result.code === 'no_api_key') return showAccount(undefined, { working: false });
      if (settings.apiKey) return showAccount(result.error, { mode: 'ownKey', working: false });
      forgetAccount();
      return showAccount('Your session ended. Sign in again.', { mode: 'signin', working: false });
    }
    if (result.code === 'limit') {
      void refreshAccount();
      return showAccount(result.error, { working: false, note: undefined });
    }
    setState({ phase: 'error', error: result.error });
  }
  showPanel(true);
}

async function trigger(options: { fresh?: boolean } = {}) {
  // The hotkey toggles: open and run when hidden, close when visible — even mid-run.
  if (state.phase !== 'hidden' && !options.fresh) {
    console.log(`[PromptButton] hotkey while ${state.phase} → closing`);
    hidePanel();
    return;
  }
  // Setup's practice step listens for the shortcut. In our own window there is nothing to improve, so
  // the press only counts as practice there; elsewhere it also runs for real.
  if (setupWin && setup.view === 'onboarding' && setup.step === 'try') {
    setup.pressedAt = Date.now();
    pushSetup();
  }
  if (setupWin?.isFocused()) {
    setup.pressedAt = Date.now();
    pushSetup();
    return;
  }
  if (busy) return;
  if (process.platform === 'darwin' && !systemPreferences.isTrustedAccessibilityClient(false)) return needAccessibility();
  const my = ++runId;
  busy = true;
  if (options.fresh) clearTimeout(noticeTimer); // a notice's timer must not close the press that replaces it
  try {
    // Capture before showing the panel so the screenshot does not include it.
    if (options.fresh) concealPanel();
    const capture = await captureContext();
    if (stale(my)) return;

    const cached = options.fresh ? null : cachedRun(capture);
    if (cached) {
      console.log(`[PromptButton] unchanged input — reopening the last result, no API call (${cached.snapshot.phase})`);
      const run = startRun(capture, { reopened: true });
      run.produced = cached.current.produced ?? 'nothing';
      run.asked = cached.current.asked ?? 0;
      run.kb = cached.current.kb;
      current = cached.current;
      busy = false;
      setState({ ...cached.snapshot });
      showPanel(true);
      return;
    }
    console.log(
      `[PromptButton] captured app="${capture.appName}" role=${capture.role || '?'} via=${capture.method} source=${capture.source} settable=${capture.valueSettable} draft=${capture.draft.length} chars screenshot=${capture.screenshot ? `${Math.round((capture.screenshot.data.length * 3) / 4 / 1024)} KB` : 'none'}`,
    );
    const run = startRun(capture, { fresh: options.fresh });
    if (capture.source === 'none') {
      current = { capture, input: { site: capture.appName, history: [], draft: '', screenshot: capture.screenshot }, report: null, text: '', answers: [] };
      await suggestForEmptyField(my);
      return;
    }
    // Never ship secrets to the model (e.g. the hotkey pressed while a .env file is focused).
    if (/sk-ant-[A-Za-z0-9_-]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|AKIA[0-9A-Z]{16}/.test(capture.draft)) {
      busy = false;
      run.ended = 'cancelled';
      notice('The focused text looks like it contains an API key or secret, so it was not sent anywhere. Click into the chat box you want to improve and press again.', { ttl: 6000 });
      return;
    }
    const input: ImproveInput = { site: capture.appName, history: [], draft: capture.draft, screenshot: capture.screenshot };
    current = { capture, input, report: null, text: '', answers: [] };
    await analyzeAndContinue();
  } catch (error) {
    if (!stale(my)) fail(error);
  }
}

/** Empty field, or a "draft" that is only the box's own hint text: read the chat on screen and suggest what to say. */
async function suggestForEmptyField(my: number) {
  if (!current) return;
  const { capture } = current;
  if (!capture.screenshot) {
    busy = false;
    if (openRun) openRun.ended = 'cancelled';
    notice(`Nothing to work with — type a draft in ${capture.appName}, or allow Screen Recording so I can read the chat.`, { ttl: 5000 });
    return;
  }
  const input: ImproveInput = { site: capture.appName, history: [], draft: '', screenshot: capture.screenshot };
  current = { ...current, input, report: null, text: '', answers: [] };
  setState({ phase: 'analyzing', appName: capture.appName, source: 'none', draft: '', report: null, text: '', error: undefined });
  showPanel(false);
  const assist = await suggestReplies(client(), input);
  if (stale(my)) return;
  console.log(`[PromptButton] reply assist: ${assist.replies.length} replies, ${assist.asks.length} asks`);
  busy = false;
  setState({ phase: 'replies', assist });
  produced('replies');
  rememberRun();
  showPanel(true);
}

// ── Voice understanding ─────────────────────────────────────────────────────────────────────────
// The renderer applies a voice intent through the same actions as the keyboard; main interprets it
// against what the box shows and keeps snapshots so each voice-applied change can be undone.

let voiceSnapshots: { state: PanelState; current: Run }[] = [];

function voiceContext(transcript: string, typed: string, questionIndex: number): VoiceContext {
  const base = { app: state.appName ?? current?.capture.appName ?? 'the app', draft: current?.input.draft ?? '', typed, transcript };
  switch (state.phase) {
    case 'done':
      return { ...base, phase: 'done', rewrite: state.text ?? current?.text ?? '' };
    case 'asking':
      return {
        ...base,
        phase: 'asking',
        current: questionIndex,
        questions: (state.report?.questions ?? []).map((q, index) => ({ index, question: q.question, suggestions: q.suggestions })),
      };
    case 'replies':
      return {
        ...base,
        phase: 'replies',
        summary: state.assist?.summary,
        replies: (state.assist?.replies ?? []).map((r, index) => ({ index, label: r.label, text: r.text })),
      };
    default:
      return { ...base, phase: base.draft.trim() ? 'other' : 'empty' };
  }
}

async function handleVoice(transcript: string, typed: string, questionIndex: number): Promise<Result<VoiceIntent>> {
  const started = Date.now();
  try {
    const intent = await interpretVoice(client(), voiceContext(transcript, typed, questionIndex));
    console.log(`[PromptButton] voice intent=${intent.intent}${intent.command ? `/${intent.command}` : ''} heard="${intent.heard}" (${Date.now() - started} ms, phase=${state.phase})`);
    return { ok: true, value: intent };
  } catch (error) {
    console.warn('[PromptButton] voice interpretation failed', error instanceof Error ? error.message : error);
    return toResult<never>(error);
  }
}

function snapshotForVoice() {
  if (!current) return;
  voiceSnapshots.push({ state: { ...state }, current: { ...current, answers: [...current.answers] } });
  if (voiceSnapshots.length > 10) voiceSnapshots.shift();
}

async function undoVoice() {
  const snap = voiceSnapshots.pop();
  if (!snap) {
    // The last voice action was an insert into the app (the panel closed): put the original back.
    if (lastInsert) await undo();
    return;
  }
  runId++; // drop anything the undone change still has in flight
  busy = false;
  current = snap.current;
  setState({ ...snap.state });
  // The run's result is the one now back on screen.
  if (openRun) {
    openRun.produced = snap.current.produced ?? 'nothing';
    openRun.kb = snap.current.kb;
    openRun.asked = snap.current.asked ?? 0;
  }
  showPanel(true);
  console.log(`[PromptButton] voice undo → ${snap.state.phase}`);
}

/** A dictated new request: becomes the draft for the full pipeline; the original field stays the insert target. */
async function voiceDraft(text: string) {
  if (!current || !text.trim()) return;
  current = { ...current, input: { ...current.input, draft: text.trim() }, report: null, text: '', answers: [] };
  runId++;
  await analyzeAndContinue();
}

/** From a captured draft: gap analysis → questions or straight to the rewrite. Also used to resume after settings. */
async function analyzeAndContinue() {
  if (!current) return;
  const { capture, input } = current;
  const my = runId;
  busy = true;
  try {
    setState({
      phase: 'analyzing',
      appName: capture.appName,
      source: capture.source,
      draft: capture.draft,
      report: null,
      text: '',
      error: undefined,
      chat: null,
      talking: false,
    });
    showPanel(false);

    // Pressed again on the prompt this app just wrote, unchanged: nothing to improve, and no need to ask the model.
    if (lastInsert && squash(input.draft) === squash(lastInsert.text) && squash(input.draft).length > 0) {
      return alreadyGood('It is the prompt I just wrote for you, unchanged.');
    }
    // "Never ask" skips the analysis, except for drafts long enough to be finished prompts already:
    // those still get the check, or pressing twice would rewrite a good prompt forever.
    if (settings.askMode === 'never' && input.draft.length < READY_CHECK_MIN_CHARS) {
      await rewrite([]);
      return;
    }
    const report = await analyzeGaps(client(), input);
    if (stale(my)) return;
    current.report = report;
    console.log(
      `[PromptButton] gap analysis mode=${report.mode} scale=${report.scale} domain=${report.domain} ambiguity=${report.ambiguity.toFixed(2)} missing=${report.missing.join(',') || '-'} questions=${report.questions.length}${report.isPlaceholder ? ' placeholder=yes' : ''}`,
    );
    if (report.isPlaceholder) {
      // The field only held its own hint text ("Queue another message…"): treat it as empty.
      console.log('[PromptButton] draft is the box’s hint text → reading the chat instead');
      await suggestForEmptyField(my);
      return;
    }
    if (report.ready) return alreadyGood(report.readyReason ?? 'It already states the goal, the context and the output you want.', report);
    const shouldAsk = settings.askMode !== 'never' && report.questions.length > 0 && (settings.askMode === 'always' || report.ambiguity >= ASK_THRESHOLD);
    if (shouldAsk) {
      busy = false;
      setState({ phase: 'asking', report, asked: true });
      produced('questions');
      current.asked = report.questions.length;
      if (openRun) openRun.asked = report.questions.length;
      rememberRun();
      showPanel(true); // the user needs focus to answer
      return;
    }
    setState({ report, asked: false });
    await rewrite([]);
  } catch (error) {
    if (!stale(my)) fail(error);
  }
}

/** Below this a draft cannot already be a complete prompt; see analyzeAndContinue. */
const READY_CHECK_MIN_CHARS = 280;

/** The "good enough" safeguard: say the prompt needs no rewrite, with the reason, and leave the field alone. */
function alreadyGood(reason: string, report: GapReport | null = null) {
  busy = false;
  console.log(`[PromptButton] already good enough: ${reason}`);
  setState({ phase: 'ready', readyReason: reason, report, asked: false });
  produced('already-good');
  rememberRun();
  showPanel(true);
}

/**
 * The user said something about the prompt on screen. The editor decides: agree and revise, defend
 * the prompt with a reason (the user can still overrule it), or answer a question.
 */
async function discuss(text: string) {
  const said = text.trim();
  if (!current || !current.text || !said) return;
  const my = runId;
  const run = current;
  const turns = run.chat ?? [];
  const before = { state: { ...state }, current: { ...run, answers: [...run.answers] } };
  busy = true;
  setState({ talking: true, chat: { user: said, reply: '', action: null } });
  try {
    const decision = await discussPrompt(client(), {
      app: run.capture.appName,
      draft: run.input.draft,
      prompt: run.text,
      domain: run.report?.domain,
      answers: run.answers,
      turns,
      message: said,
    });
    if (stale(my)) return;
    console.log(`[PromptButton] chat → ${decision.action}: "${decision.reply.slice(0, 120)}"`);
    run.chat = [...turns, { role: 'user', text: said }, { role: 'assistant', text: decision.reply, action: decision.action }];
    run.contested = decision.action === 'defend' ? said : undefined;
    setState({ talking: false, chat: { user: said, reply: decision.reply, action: decision.action } });
    if (decision.action === 'revise') {
      voiceSnapshots.push(before); // Undo puts back the prompt as it was before this change
      if (voiceSnapshots.length > 10) voiceSnapshots.shift();
      return rewrite(run.answers, { previous: run.text, request: decision.instruction }, true);
    }
    busy = false;
    showPanel(true);
  } catch (error) {
    if (stale(my)) return;
    busy = false;
    const result = toResult<never>(error);
    // Sign-in and allowance problems go to the account screen; anything else leaves the prompt on screen.
    if (!result.ok && (result.code === 'no_api_key' || result.code === 'auth' || result.code === 'limit')) return fail(error);
    setState({ talking: false, chat: { user: said, reply: `No reply this time (${result.ok ? 'unknown error' : result.error}). Your prompt is unchanged; try again.`, action: 'answer' } });
    showPanel(true);
  }
}

/** After a defence: the user overrules it ("Change it anyway") or lets it stand. */
async function chatDecision(change: boolean) {
  if (!current) return;
  const contested = current.contested;
  current.contested = undefined;
  if (!change || !contested) return setState({ chat: null });
  current.chat = [...(current.chat ?? []), { role: 'user', text: 'Change it anyway.' }, { role: 'assistant', text: 'Changing it.', action: 'revise' }];
  voiceSnapshots.push({ state: { ...state, chat: null }, current: { ...current, answers: [...current.answers] } });
  setState({ chat: { user: contested, reply: 'Your call. Changing it.', action: 'revise' } });
  return rewrite(current.answers, { previous: current.text, request: contested }, true);
}

async function rewrite(answers: UserAnswer[], revision?: { previous: string; request: string }, change = false) {
  if (!current) return;
  const my = runId;
  current.answers = answers;
  busy = true;
  try {
    stopCompare();
    setState({ phase: 'rewriting', text: '', compare: null, compareOffer: null });
    const options: RewriteOptions = {
      mode: current.report?.mode,
      domain: current.report?.domain,
      scale: current.report?.scale,
      expert: current.report?.expert,
      depth: settings.depth,
    };
    if (revision) {
      options.previous = revision.previous;
      options.revision = revision.request;
    }
    // Which knowledge-base techniques go in. A revision keeps the first rewrite's choice, so the report describes one prompt.
    const full = lengthGuide(current.input.draft.length + answers.reduce((n, a) => n + a.answer.length, 0), options).kind === 'master';
    if (full && options.domain) {
      // A revision keeps the first choice, except that a technique left out to measure it goes back in when nothing can be reported any more.
      const kept = current.kb && !sharesOutcomes() && current.kb.heldOut ? { used: [...current.kb.techniques, current.kb.heldOut], heldOut: null } : current.kb ? { used: current.kb.techniques, heldOut: current.kb.heldOut } : null;
      const plan = revision && kept ? kept : planTechniques({ domain: options.domain, mode: options.mode, scale: options.scale, site: current.input.site, draft: current.input.draft, holdout: sharesOutcomes() });
      options.kbHoldout = plan.heldOut ?? undefined;
      current.kb = { techniques: plan.used, heldOut: plan.heldOut, domain: options.domain, scale: options.scale ?? 'deliverable', family: familyOf(current.input.site) };
    } else {
      current.kb = undefined;
    }
    const text = await rewritePrompt(
      client(),
      current.input,
      answers,
      (delta) => {
        if (!current || stale(my)) return;
        current.text += delta;
        setState({ text: current.text });
      },
      options,
    );
    if (stale(my)) return;
    current.text = text;
    busy = false;
    setState({ phase: 'done', text, compare: null, compareOffer: blindOffer(full) });
    produced(full ? 'prompt' : 'tightened', current.kb, true);
    if (change && openRun) openRun.changes++;
    rememberRun();
    showPanel(true);
  } catch (error) {
    if (!stale(my)) fail(error);
  }
}

/** One plain sentence for each way an insert can end with the prompt on the clipboard instead of in the app. */
function insertMessage(result: InsertResult, appName: string): string {
  const onClipboard = `Your prompt is on the clipboard: click the chat box and press ${PASTE_KEYS}.`;
  switch (result.reason) {
    case 'app_gone':
      return `${appName} is no longer open, so nothing was pasted. Your prompt is on the clipboard.`;
    case 'not_frontmost':
      return `${appName} did not come to the front, so nothing was typed. ${onClipboard}`;
    case 'secure_input':
      return `macOS is blocking typed keys because a password field or Secure Keyboard Entry is active. ${onClipboard}`;
    case 'field_changed':
      return `The text box in ${appName} changed after you pressed the shortcut, so it was left alone. ${onClipboard}`;
    case 'not_changed':
      return `${appName} did not take the paste. The chat box may have lost focus. ${onClipboard}`;
    case 'no_field':
      return `No text box was selected in ${appName}. ${onClipboard}`;
    case 'no_target':
      return `Copied. Press ${PASTE_KEYS} where you want the prompt.`;
    default:
      return `Could not paste into ${appName}${result.detail ? ` (${result.detail})` : ''}. ${onClipboard}`;
  }
}

/** Shows how an insert ended. Returns true when the prompt is in the app (or was sent to it). */
function reportInsert(result: InsertResult, appName: string, chars: number): boolean {
  console.log(`[PromptButton] insert into "${appName}": ${result.outcome}${result.reason ? ` (${result.reason}${result.detail ? `: ${result.detail}` : ''})` : ''} (${chars} chars)`);
  if (result.outcome === 'replaced' || result.outcome === 'pasted') {
    hidePanel();
    return true;
  }
  if (result.outcome === 'unverified') {
    // Sent to the app in front, but the app does not let us read the box to check.
    hidePanel();
    notice(`Pasted into ${appName}. Not there? Press ${PASTE_KEYS}: the prompt is still on your clipboard.`, { ttl: 4500 });
    return true;
  }
  if (result.reason === 'no_permission') {
    needAccessibility();
    return false;
  }
  // Select-all-and-paste only helps when the app is there and takes keys.
  const canForce = result.reason === 'not_changed' || result.reason === 'no_field' || result.reason === 'field_changed';
  notice(canForce ? `${insertMessage(result, appName)} Or press ↵ to replace everything in the box.` : insertMessage(result, appName), {
    offerForcePaste: canForce,
    ttl: canForce ? undefined : 9000,
  });
  return false;
}

/** Outcomes are reported only when the user is signed in and has "Help improve rewrites" on. Otherwise no technique is left out on purpose either: a weaker rewrite that teaches nothing helps no one. */
function sharesOutcomes(): boolean {
  return Boolean(settings.account) && settings.shareOutcomes;
}

/**
 * Tells the server how a full prompt fared: technique ids, a signal, a random id for the press (so its
 * reports join up; it is not linked to the user or any other press) and the kind of app from a fixed
 * list. Never text. Silent on failure: feedback must not get in the way.
 */
function reportOutcome(signal: 'inserted' | 'undone' | 'rated_up' | 'rated_down' | 'dismissed' | 'blind_rewrite' | 'blind_original' | 'blind_same', kb: RunTechniques | undefined, run?: { reportId?: string; kind?: AppKind } | null) {
  if (!kb || !sharesOutcomes()) return;
  const joined = run?.reportId && run.kind ? { run: run.reportId, app: run.kind } : {};
  void accountApi('/outcome', { auth: true, body: { signal, techniques: kb.techniques, heldOut: kb.heldOut, domain: kb.domain, scale: kb.scale, family: kb.family, kb: KB_VERSION, ...joined } }).catch(() => {});
}

/** The prompt is in the app: remember it for Undo and the rating question, and report it. The pair is sent only when the user switched sharing on; the server scrubs it before storing. */
function recordInsert(capture: Capture, text: string, run: OpenRun | null) {
  const kb = current?.kb;
  lastInsert = { capture, original: capture.draft, text, kb, at: Date.now(), id: run?.id };
  if (run && (run.produced === 'prompt' || run.produced === 'tightened')) lastPrompt = { id: run.id, reportId: run.reportId, kind: run.kind, app: appLabel(capture), kb, at: Date.now() };
  lastRun = null; // pressing again on this field is a new press, not the same result shown again
  reportOutcome('inserted', kb, run);
  // The menus now offer the rating, until it is answered or RATE_FOR_MS has passed.
  buildTray();
  clearTimeout(rateMenuTimer);
  rateMenuTimer = setTimeout(buildTray, RATE_FOR_MS + 1000);
  if (kb && settings.sharePairs && settings.account && capture.draft.trim()) {
    void accountApi('/pair', { auth: true, body: { consent: true, draft: capture.draft, rewritten: text, techniques: kb.techniques, heldOut: kb.heldOut, domain: kb.domain, scale: kb.scale, family: kb.family, kb: KB_VERSION } }).catch(() => {});
  }
}

/**
 * While an insert is in flight the run is taken off `openRun`, so a press of the shortcut meanwhile cannot
 * write it down as closed. It is written once the insert has landed, or put back when the box stays open
 * (the insert ended on the clipboard and offers "replace everything").
 */
function settleInsert(run: OpenRun | null, ended: Ended, landed: boolean) {
  if (!run) return;
  run.ended = ended;
  if (landed || openRun) writeRun(run, ended);
  else openRun = run;
}

async function accept(text: string) {
  if (!current) return;
  const { capture } = current;
  const run = openRun;
  openRun = null;
  current.text = text; // what "replace everything" pastes if this attempt ends on the clipboard
  // Give focus back to the target app before writing; our window must not be key.
  concealPanel();
  try {
    const result = await insertText(capture, text);
    const landed = reportInsert(result, capture.appName, text.length);
    settleInsert(run, endedBy(result), landed);
    if (landed) recordInsert(capture, text, run);
  } catch (error) {
    settleInsert(run, 'copied', false);
    await clipboard.writeText(text);
    reportInsert({ outcome: 'copied', reason: 'failed', detail: message(error) }, capture.appName, text.length);
  }
}

async function handleAction(action: RendererAction) {
  switch (action.type) {
    case 'answers':
      return rewrite(action.answers);
    case 'skip':
      return rewrite([]);
    case 'refine':
      if (!current || !action.note.trim()) return;
      // Revise the previous rewrite instead of regenerating, so the parts the user liked survive.
      return rewrite(current.answers, { previous: current.text, request: action.note.trim() }, true);
    case 'chat':
      return discuss(action.text);
    case 'chatDecision':
      return chatDecision(action.change);
    case 'improveAnyway': {
      if (!current) return;
      const note = action.note?.trim();
      // With a note: change only that in the user's own prompt. Without: a full pass, because they asked for one.
      return note ? rewrite([], { previous: current.input.draft, request: note }) : rewrite([]);
    }
    case 'accept':
    case 'reply':
      return accept(action.text);
    case 'copy':
      await clipboard.writeText(action.text);
      if (openRun) openRun.ended = 'copied';
      return notice('Copied to the clipboard.', { ttl: 1800 });
    case 'forcePaste':
      if (current) {
        const { capture, text } = current;
        const run = openRun;
        openRun = null;
        concealPanel(); // focus must leave the panel before the keystrokes
        const result = await forcePaste(capture, text);
        if (result.outcome === 'copied') settleInsert(run, 'copied', false);
        // A second failure is not offered a third try: say what happened and leave it on the clipboard.
        if (result.outcome === 'copied') {
          console.log(`[PromptButton] replace-all into "${capture.appName}": copied (${result.reason})`);
          if (result.reason === 'no_permission') return needAccessibility();
          return notice(insertMessage(result, capture.appName), { ttl: 9000 });
        }
        const landed = reportInsert(result, capture.appName, text.length);
        settleInsert(run, endedBy(result), landed);
        if (landed) recordInsert(capture, text, run);
      }
      return;
    case 'cancel':
      return hidePanel();
    case 'rate':
      return rateLast(action.up);
    case 'dictate':
      if (!action.on) return stopDictation();
      // The panel must be key for the mic prompt and for typing to land in the field afterwards.
      win?.focus();
      console.log('[PromptButton] voice input on');
      return startDictation((event) => {
        if (event.type === 'final' || event.type === 'error') console.log(`[PromptButton] voice input ${event.type === 'final' ? `done (${event.text.length} chars)` : `error: ${event.error}`}`);
        win?.webContents.send('pb:dictation', event);
      });
    case 'voiceSnapshot':
      return snapshotForVoice();
    case 'undoVoice':
      return undoVoice();
    case 'voiceDraft':
      return voiceDraft(action.text);
    case 'refresh':
      return trigger({ fresh: true });
    case 'compare':
      return compareBlind();
    case 'pick':
      return pickBlind(action.choice);
    case 'endCompare':
      stopCompare();
      setState({ compare: null });
      return showPanel(true);
    case 'requestCode':
    case 'verifyCode':
    case 'changeEmail':
    case 'signOut':
    case 'upgrade':
    case 'manageBilling':
    case 'ownKeyMode':
    case 'saveOwnKey':
      accountSurface = 'panel';
      return accountAction(action);
    case 'openSettings':
      hidePanel();
      return openSetup('settings');
    case 'saveSettings':
      // Preferences only: the key and the session are changed through the account actions.
      settings = { ...action.settings, apiKey: settings.apiKey, account: settings.account, pet: settings.pet, showPet: settings.showPet };
      saveSettings(settings);
      win?.setContentProtection(settings.hideFromCapture);
      petWin?.setContentProtection(settings.hideFromCapture);
      buildTray();
      pushSetup();
      if (resumeAfterSettings && current) {
        resumeAfterSettings = false;
        console.log('[PromptButton] key saved — resuming the interrupted run');
        return analyzeAndContinue();
      }
      return hidePanel();
  }
}

async function undo() {
  if (!lastInsert) return;
  if (!lastInsert.undone) {
    lastInsert.undone = true;
    lastRun = null; // the draft is back: the next press is a new one
    // An undo of the last prompt is its own answer to "better answer?": the question is not asked as well.
    const prompt = lastPrompt && lastPrompt.id === lastInsert.id ? lastPrompt : null;
    if (prompt) prompt.undone = true;
    reportOutcome('undone', lastInsert.kb, prompt);
    if (settings.keepReceipts && lastInsert.id) receipts.add({ v: 1, t: 'undo', id: lastInsert.id, at: new Date().toISOString() });
    buildTray();
    refreshResults();
  }
  try {
    const result = await insertText(lastInsert.capture, lastInsert.original);
    if (result.outcome === 'copied') notice(`Could not put your draft back by itself. It is on the clipboard: press ${PASTE_KEYS}.`, { ttl: 6000 });
    else notice('Restored your original draft.', { ttl: 2000 });
  } catch {
    await clipboard.writeText(lastInsert.original);
    notice('Original draft copied to the clipboard.', { ttl: 3000 });
  }
}

// ── Menu bar item ─────────────────────────────────────────────────────────────────────────────────
// macOS draws the idle states from template images (black and clear), tinting them for a light or dark
// menu bar and for the open menu, as a menu bar extra should look. The colour arrives only with status:
// Dash in amber while a request runs (Ember: the accent marks the primary action and status). A hollow
// Dash with closed eyes means setup is not finished: the one permission the app needs is missing.

type TrayMode = 'ready' | 'busy' | 'off';
let trayModeShown: TrayMode | null = null;
let permissions: Permissions = { accessibility: 'unsupported', screen: 'unsupported', microphone: 'unsupported' };

function trayMode(): TrayMode {
  if (state.phase === 'capturing' || state.phase === 'analyzing' || state.phase === 'rewriting') return 'busy';
  return hasRequired(permissions) ? 'ready' : 'off';
}

function trayImage(mode: TrayMode): Electron.NativeImage {
  const dir = path.join(__dirname, '..', 'assets', 'tray');
  // Electron loads the @2x file next to it and marks *Template.png files as template images.
  const file = IS_MAC ? { ready: 'trayTemplate.png', off: 'trayOffTemplate.png', busy: 'trayBusy.png' }[mode] : mode === 'off' ? 'trayWinOff.png' : 'trayWin.png';
  return nativeImage.createFromPath(path.join(dir, file));
}

function updateTrayIcon() {
  if (!tray) return;
  const mode = trayMode();
  trayModeShown = mode;
  tray.setImage(trayImage(mode));
  const name = app.getName();
  tray.setToolTip(mode === 'off' ? `${name}: needs Accessibility access` : mode === 'busy' ? `${name}: working…` : `${name}: ${hotkeyLabel()}`);
}

/** The update line for the menus: nothing to show while there is no newer version. */
function updateMenuItems(): Electron.MenuItemConstructorOptions[] {
  const status: UpdateStatus = updater?.status() ?? { phase: 'none' };
  switch (status.phase) {
    case 'available':
      return [{ label: `Update to ${status.version}…`, click: () => void updater?.install() }, { type: 'separator' }];
    case 'downloading':
      return [{ label: `Downloading ${status.version}… ${status.percent}%`, enabled: false }, { type: 'separator' }];
    case 'installing':
      return [{ label: `Installing ${status.version}…`, enabled: false }, { type: 'separator' }];
    case 'failed':
      return [{ label: `Update to ${status.version} failed. Try again…`, toolTip: status.error, click: () => void updater?.install() }, { type: 'separator' }];
    default:
      return [];
  }
}
async function checkForUpdatesNow() {
  const status = await updater?.check();
  if (status?.phase === 'available') return;
  await dialog.showMessageBox({ type: 'info', message: `${app.getName()} is up to date`, detail: `You have version ${app.getVersion()}.` });
}

function buildTray() {
  if (!tray) {
    tray = new Tray(trayImage(trayMode()));
    // Windows tray icons open their menu on right-click only; make a left-click do the same.
    if (!IS_MAC) tray.on('click', () => tray?.popUpContextMenu());
  }
  updateTrayIcon();
  const ready = hasRequired(permissions);
  tray.setContextMenu(
    Menu.buildFromTemplate([
      ...(ready
        ? []
        : ([
            { label: 'Finish setup…', click: () => needAccessibility() },
            { type: 'separator' },
          ] as Electron.MenuItemConstructorOptions[])),
      ...updateMenuItems(),
      { label: `Improve prompt  ${hotkeyLabel()}`, enabled: ready, click: () => void trigger() },
      { label: 'Undo last insert', click: () => void undo(), enabled: lastInsert !== null },
      ...rateMenuItems(),
      { type: 'separator' },
      ...(IS_MAC ? ([{ label: 'Show Dash on screen', type: 'checkbox', checked: settings.showPet, click: (item) => setShowPet(item.checked) }] as Electron.MenuItemConstructorOptions[]) : []),
      { label: 'Settings…', accelerator: 'CommandOrControl+,', click: () => openSetup('settings') },
      { label: 'Results…', click: () => openSetup('settings', { pane: 'results' }) },
      { label: 'Account…', click: () => openSetup('settings', { pane: 'account' }) },
      ...(IS_MAC && app.isPackaged ? ([{ label: 'Check for Updates…', click: () => void checkForUpdatesNow() }] as Electron.MenuItemConstructorOptions[]) : []),
      { type: 'separator' },
      { label: `Quit ${app.getName()}`, role: 'quit' },
    ]),
  );
}

// ── Shortcut ──────────────────────────────────────────────────────────────────────────────────────

/** Registers the saved shortcut, or both defaults. Returns the chords another app or macOS already owns. */
function registerShortcuts(): string[] {
  globalShortcut.unregisterAll();
  const failed: string[] = [];
  for (const chord of shortcutsFor(settings.shortcut)) {
    let ok = false;
    try {
      ok = globalShortcut.register(chord, () => {
        console.log(`[PromptButton] hotkey ${chord}`);
        void trigger();
      });
    } catch {
      ok = false;
    }
    if (!ok) {
      failed.push(chord);
      console.error(`[PromptButton] could not register ${chord}; another app owns it.`);
    }
  }
  return failed;
}

/** Saves a new shortcut if it can be registered; otherwise keeps the old one and says why. */
function applyShortcut(accelerator: string | null): string | undefined {
  if (accelerator && !validShortcut(accelerator)) return `Use ${IS_MAC ? '⌘, ⌃ or ⌥' : 'Ctrl or Alt'} with one other key.`;
  const previous = settings.shortcut;
  settings = { ...settings, shortcut: accelerator };
  if (accelerator && registerShortcuts().length > 0) {
    settings = { ...settings, shortcut: previous };
    registerShortcuts();
    return `${shortcutKeys(accelerator).join(IS_MAC ? '' : '+')} is already used by ${IS_MAC ? 'macOS' : 'Windows'} or another app. Try a different one.`;
  }
  if (!accelerator) registerShortcuts();
  saveSettings(settings);
  buildTray();
  setState({});
  return undefined;
}

// ── Settings and first-run setup window ─────────────────────────────────────────────────────────
// One ordinary window for both: setup walks through the steps once, Settings holds panes. It is a
// real window (title bar, ⌘W, ⌘,), not the floating panel, because people come here on purpose.

let setupWin: BrowserWindow | null = null;
const setup = {
  view: 'settings' as SetupState['view'],
  step: 'welcome' as OnboardingStep,
  pane: 'general' as SetupPane,
  revoked: false,
  updatedFrom: null as string | null,
  accountError: undefined as string | undefined,
  recording: false,
  shortcutError: undefined as string | undefined,
  pressedAt: null as number | null,
  /** What happened to the last money-back request, shown under the button. */
  moneyBackNote: undefined as string | undefined,
};
const SETUP_WIDTH = 640;
const LINKS = {
  site: 'https://firstry.ai',
  privacy: 'https://firstry.ai/privacy.html',
  terms: 'https://firstry.ai/terms.html',
  results: 'https://firstry.ai/results.html',
  moneyBack: 'https://firstry.ai/terms.html#money-back',
  support: 'mailto:hello@firstry.ai',
} as const;

function setupState(): SetupState {
  return {
    view: setup.view,
    step: setup.step,
    pane: setup.pane,
    platform: process.platform,
    version: app.getVersion(),
    settings: publicSettings(),
    accountScreen: currentScreen(),
    accountError: setup.accountError,
    permissions,
    revoked: setup.revoked,
    updatedFrom: setup.updatedFrom,
    shortcut: {
      keys: shortcutsFor(settings.shortcut).map(shortcutKeys),
      label: hotkeyLabel(),
      custom: settings.shortcut !== null,
      recording: setup.recording,
      error: setup.shortcutError,
    },
    shortcutPressedAt: setup.pressedAt,
    openAtLogin: app.getLoginItemSettings().openAtLogin,
    // Read from the file only while the Results pane is on screen.
    results: setup.view === 'settings' && setup.pane === 'results' ? summarize(receipts.read()) : null,
    moneyBack: setup.view === 'settings' && setup.pane === 'results' ? moneyBackPeriods() : null,
    moneyBackNote: setup.moneyBackNote,
  };
}

/**
 * Money back by your own numbers (site/terms.html#money-back): a paid period can be claimed once it has
 * ended, until 14 days after. Shown for a subscriber: the period running now (its counts so far, to watch)
 * and the one that ended, while it can still be claimed. The ended one is assumed to be as long as the
 * current one, as Stripe bills monthly; the server allows for months of different lengths. After a
 * cancellation the last period is kept, so it can be claimed once it ends.
 */
const CLAIM_FOR_S = 14 * 24 * 60 * 60;
function moneyBackPeriods(): MoneyBackPeriod[] | null {
  const start = accountView?.periodStart, end = accountView?.periodEnd ?? accountView?.resetsAt;
  if (!start || !end) return null;
  const all = receipts.read();
  const now = Date.now() / 1000;
  const period = (which: MoneyBackPeriod['which'], from: number, to: number): MoneyBackPeriod => {
    const counts = periodCounts(all, from, to);
    return { which, from, to, counts, qualifies: qualifies(counts), running: now < to, asked: settings.refundsAsked.includes(from) };
  };
  const periods: MoneyBackPeriod[] = [];
  if (now < end + CLAIM_FOR_S) periods.push(period('current', start, end));
  if (now < start + CLAIM_FOR_S) periods.push(period('previous', start - (end - start), start));
  return periods.length ? periods : null;
}

/** Sends a money-back request with that period's counts; the server checks the rule again and records it. */
async function askMoneyBack(which: MoneyBackPeriod['which']) {
  const period = moneyBackPeriods()?.find((p) => p.which === which);
  if (!period || !period.qualifies || period.asked || period.running) return;
  setup.moneyBackNote = 'Sending…';
  pushSetup();
  try {
    const answer = await accountApi<{ status: string; message: string }>('/refund', { auth: true, body: { periodStart: period.from, periodEnd: period.to, ...period.counts } });
    settings = { ...settings, refundsAsked: [...settings.refundsAsked, period.from].slice(-24) };
    saveSettings(settings);
    setup.moneyBackNote = answer.message;
    console.log(`[PromptButton] money back asked for the ${which} period (kept ${period.counts.kept}, judged ${period.counts.judged}, better ${period.counts.better})`);
  } catch (error) {
    if (error instanceof SessionEnded) forgetAccount();
    setup.moneyBackNote = message(error);
  }
  pushSetup();
}

function pushSetup() {
  setupWin?.webContents.send('pb:setup:state', setupState());
}

function openSetup(view: SetupState['view'], options: { step?: OnboardingStep; pane?: SetupPane; revoked?: boolean; updatedFrom?: string | null } = {}) {
  setup.view = view;
  if (view === 'onboarding') setup.step = options.step ?? 'welcome';
  setup.pane = options.pane ?? settings.lastPane;
  setup.revoked = options.revoked ?? false;
  setup.updatedFrom = options.updatedFrom ?? null;
  setup.accountError = undefined;
  setup.shortcutError = undefined;
  setup.pressedAt = null;
  accountSurface = 'window';
  if (accountScreen.working) accountScreen = { ...accountScreen, working: false };
  permissions = readPermissions();
  if (settings.account) void refreshAccount();
  if (!setupWin) createSetupWindow();
  else pushSetup();
  if (setupWin!.webContents.isLoading()) setupWin!.once('ready-to-show', () => revealSetup());
  else revealSetup();
}

function revealSetup() {
  if (!setupWin) return;
  setupWin.show();
  setupWin.focus();
  // A menu bar app is never frontmost by itself; bring this window in front of the app in use.
  if (IS_MAC) app.focus({ steal: true });
}

function createSetupWindow() {
  setupWin = new BrowserWindow({
    width: SETUP_WIDTH,
    height: 520,
    useContentSize: true,
    show: false,
    title: app.getName(),
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    // Graphite underneath so nothing flashes white before the page paints.
    backgroundColor: IS_MAC ? '#00000000' : '#15171c',
    ...(IS_MAC
      ? { titleBarStyle: 'hiddenInset' as const, trafficLightPosition: { x: 14, y: 14 }, vibrancy: 'hud' as const, visualEffectState: 'active' as const }
      : { autoHideMenuBar: true }),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  if (!IS_MAC) setupWin.removeMenu();
  void setupWin.loadFile(path.join(__dirname, 'renderer', 'index.html'), { hash: 'setup' });
  setupWin.on('closed', () => {
    setupWin = null;
    accountSurface = 'panel';
    if (setup.recording) {
      setup.recording = false;
      registerShortcuts();
    }
  });
  const contents = setupWin.webContents;
  contents.on('before-input-event', (event, input) => {
    const primary = IS_MAC ? input.meta : input.control;
    if (input.type === 'keyDown' && primary && !input.alt && !input.shift && input.key.toLowerCase() === 'w') {
      event.preventDefault();
      setupWin?.close();
    }
  });
  // Links open in the browser, never inside the app.
  contents.setWindowOpenHandler(({ url }) => {
    if (/^(https:|mailto:)/.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
}

async function handleSetupAction(action: SetupAction) {
  switch (action.type) {
    case 'step':
      setup.step = action.step;
      if (action.step === 'try') setup.pressedAt = null;
      break;
    case 'pane':
      setup.pane = action.pane;
      setup.shortcutError = undefined;
      settings = { ...settings, lastPane: action.pane };
      saveSettings(settings);
      if (action.pane === 'account' && settings.account) void refreshAccount();
      // The money-back periods come from the account's billing period: fetch it fresh, then show the pane again.
      if (action.pane === 'results' && settings.account) void refreshAccount();
      setup.moneyBackNote = undefined;
      break;
    case 'finishOnboarding':
      settings = { ...settings, onboarded: ONBOARDING_VERSION };
      saveSettings(settings);
      console.log('[PromptButton] setup finished');
      setupWin?.close();
      return;
    case 'restartOnboarding':
      setup.view = 'onboarding';
      setup.step = 'welcome';
      break;
    case 'requestPermission':
      await requestPermission(action.permission);
      permissions = readPermissions();
      buildTray();
      break;
    case 'openPermissionPane':
      openPermissionPane(action.permission);
      return;
    case 'resetPermission':
      await resetPermission(action.permission, BUNDLE_ID);
      permissions = readPermissions();
      buildTray();
      break;
    case 'relaunch': {
      // Screen Recording takes effect only in a new process. Come back to the same place.
      const where = setup.view === 'onboarding' ? `--pmp-setup=onboarding:${setup.step}` : `--pmp-setup=settings:${setup.pane}`;
      app.relaunch({ args: [...process.argv.slice(1).filter((a) => !a.startsWith('--pmp-setup=')), where] });
      app.exit(0);
      return;
    }
    case 'prefs':
      settings = { ...settings, ...action.prefs };
      saveSettings(settings);
      buildTray(); // whether the last prompt can be rated depends on these switches
      win?.setContentProtection(settings.hideFromCapture);
      petWin?.setContentProtection(settings.hideFromCapture);
      break;
    case 'openAtLogin':
      app.setLoginItemSettings({ openAtLogin: action.on });
      break;
    case 'recordShortcut':
      // While recording, the current chords must not fire, or pressing them could not be recorded.
      setup.recording = action.on;
      setup.shortcutError = undefined;
      if (action.on) globalShortcut.unregisterAll();
      else registerShortcuts();
      break;
    case 'setShortcut':
      setup.recording = false;
      setup.shortcutError = applyShortcut(action.accelerator);
      break;
    case 'account':
      accountSurface = 'window';
      setup.accountError = undefined;
      return accountAction(action.action as AccountAction);
    case 'open':
      void shell.openExternal(LINKS[action.target]);
      return;
    case 'refund':
      return askMoneyBack(action.which);
    case 'results': {
      if (action.do === 'reveal') {
        const file = receipts.file();
        if (fs.existsSync(file)) shell.showItemInFolder(file);
        else void shell.openPath(path.dirname(file));
        return;
      }
      const options = {
        type: 'warning' as const,
        message: 'Clear your results?',
        detail: `This deletes the record of every press on this ${IS_MAC ? 'Mac' : 'computer'}. It cannot be undone. Reports already shared through "Help improve rewrites" are not affected.`,
        buttons: ['Clear results', 'Cancel'],
        defaultId: 1,
        cancelId: 1,
      };
      const { response } = setupWin ? await dialog.showMessageBox(setupWin, options) : await dialog.showMessageBox(options);
      if (response !== 0) return;
      receipts.clear();
      console.log('[PromptButton] results cleared');
      break;
    }
    case 'close':
      setupWin?.close();
      return;
    case 'quit':
      app.quit();
      return;
  }
  pushSetup();
}

/** The app menu appears while the settings window is in front: ⌘, ⌘W, ⌘Q and the Edit commands. */
function buildAppMenu() {
  const template: Electron.MenuItemConstructorOptions[] = [
    ...(IS_MAC
      ? ([
          {
            label: app.getName(),
            submenu: [
              { role: 'about' },
              { type: 'separator' },
              { label: 'Settings…', accelerator: 'Command+,', click: () => openSetup('settings') },
              { type: 'separator' },
              { role: 'hide' },
              { role: 'hideOthers' },
              { role: 'unhide' },
              { type: 'separator' },
              { role: 'quit' },
            ],
          },
        ] as Electron.MenuItemConstructorOptions[])
      : []),
    { role: 'editMenu' },
    { role: 'windowMenu' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// Testing: PMP_USER_DATA=/some/dir runs with its own settings, as a fresh install would, beside the installed app.
if (process.env.PMP_USER_DATA) app.setPath('userData', path.resolve(process.env.PMP_USER_DATA));
else {
  // The app has had other names and kept its settings in a folder of each. Bring them
  // over once, so a renamed install still knows its shortcut, its account and that setup is done.
  try {
    const current = path.join(app.getPath('userData'), 'settings.json');
    // Newest first: it was briefly "Firstry" (one word) between the two.
    const legacy = [['Firs', 'try'].join(''), ['Pimp', 'My', 'Prompt'].join(' ')]
      .map((name) => path.join(app.getPath('appData'), name, 'settings.json'))
      .find((file) => fs.existsSync(file));
    if (!fs.existsSync(current) && legacy) {
      fs.mkdirSync(path.dirname(current), { recursive: true });
      fs.copyFileSync(legacy, current);
    }
  } catch {
    // a fresh start is the worst case
  }
}

const BUNDLE_ID = 'ai.firstry.mac';
/** The .app this process runs from (macOS), or the executable elsewhere. */
const OWN_BUNDLE = IS_MAC ? app.getPath('exe').replace(/\/Contents\/MacOS\/[^/]+$/, '') : app.getPath('exe');
/** Updates without reinstalling (update.ts). The menus show what it reports. */
let updater: ReturnType<typeof createUpdater> | null = null;

// One copy only: a second launch would add a second tray icon and fight over the hotkey.
if (!app.requestSingleInstanceLock({ bundle: OWN_BUNDLE, version: app.getVersion() })) app.quit();
app.on('second-instance', (_event, _argv, _cwd, data) => {
  const other = data as { bundle?: string; version?: string } | undefined;
  // A different copy was opened (a newly downloaded version, usually): step aside for it. Staying
  // would leave the old version running, and its permissions do not cover the new one.
  if (IS_MAC && app.isPackaged && other?.bundle && other.bundle !== OWN_BUNDLE) {
    console.log(`[PromptButton] another copy was opened (${other.version} at ${other.bundle}) → quitting so it can run`);
    app.releaseSingleInstanceLock();
    spawn('/usr/bin/open', ['-n', other.bundle], { detached: true, stdio: 'ignore' }).unref();
    app.quit();
    return;
  }
  // Opening the app again (Finder, Spotlight) is how people look for it: show Settings.
  console.log('[PromptButton] second launch → showing Settings');
  openSetup(settings.onboarded < ONBOARDING_VERSION ? 'onboarding' : 'settings');
});

/**
 * Run from the disk image or straight from Downloads, macOS starts the app from a random read-only
 * place ("translocation"), and permissions granted there do not stick. Offer to move it first.
 * Returns true when the app is moving (it relaunches from Applications by itself).
 */
async function offerMoveToApplications(): Promise<boolean> {
  if (!IS_MAC || !app.isPackaged || app.isInApplicationsFolder()) return false;
  if (!/\/AppTranslocation\/|^\/Volumes\//.test(OWN_BUNDLE)) return false;
  const { response } = await dialog.showMessageBox({
    type: 'question',
    message: `Move ${app.getName()} to the Applications folder?`,
    detail: 'It is running from the disk image. macOS only remembers its permissions once it is in Applications.',
    buttons: ['Move to Applications', 'Not now'],
    defaultId: 0,
    cancelId: 1,
  });
  if (response !== 0) return false;
  try {
    return app.moveToApplicationsFolder({
      // An older copy is in Applications: replace it (quitting it first if it is running).
      conflictHandler: () => true,
    });
  } catch (error) {
    console.warn('[PromptButton] could not move to Applications:', message(error));
    await dialog.showMessageBox({ type: 'warning', message: 'Could not move the app', detail: `Drag ${app.getName()} into Applications yourself, then open it from there.` });
    return false;
  }
}

app.whenReady().then(async () => {
  if (!app.hasSingleInstanceLock()) return;
  settings = loadSettings();
  app.dock?.hide(); // menu-bar utility, no Dock icon
  if (await offerMoveToApplications()) return;
  permissions = readPermissions();
  // An update can leave macOS refusing the new build while System Settings still shows the switch on.
  const previousVersion = settings.lastVersion;
  const updatedFrom = previousVersion && previousVersion !== app.getVersion() ? previousVersion : null;
  if (previousVersion !== app.getVersion()) {
    settings = { ...settings, lastVersion: app.getVersion() };
    saveSettings(settings);
  }
  console.log(`[PromptButton] version ${app.getVersion()}${updatedFrom ? ` (updated from ${updatedFrom})` : ''} at ${OWN_BUNDLE}`);
  buildAppMenu();
  createWindow();
  createPet();
  buildTray();
  powerMonitor.on('resume', () => { rebuildHiddenWindow('wake'); rebuildPet(); });
  powerMonitor.on('unlock-screen', () => { rebuildHiddenWindow('unlock'); rebuildPet(); });
  // Spaces belong to displays: plugging one in or out reshuffles them under a window that already exists.
  screen.on('display-added', () => { rebuildHiddenWindow('a display change'); rebuildPet(); });
  screen.on('display-removed', () => { rebuildHiddenWindow('a display change'); rebuildPet(); });
  screen.on('display-metrics-changed', () => { if (petWin && !petDrag) movePet(petSpot(settings.pet)); });

  // Permissions change outside the app (System Settings) and can be revoked at any time: follow them,
  // so the menu bar item and an open setup screen update the moment the switch moves.
  setInterval(() => {
    const next = readPermissions();
    if (JSON.stringify(next) === JSON.stringify(permissions)) return;
    console.log(`[PromptButton] permissions: accessibility=${next.accessibility} screen=${next.screen} microphone=${next.microphone}`);
    const regained = !hasRequired(permissions) && hasRequired(next);
    permissions = next;
    if (state.phase === 'hidden') petMood(restingMood());
    if (regained) {
      setup.revoked = false;
      setup.updatedFrom = null;
    }
    buildTray();
    pushSetup();
  }, 1500);

  if (IS_MAC) {
    console.log(`[PromptButton] permissions: accessibility=${permissions.accessibility} screen-recording=${permissions.screen} microphone=${permissions.microphone}`);
  }

  const failed = registerShortcuts();
  if (settings.shortcut && failed.length > 0) {
    // The saved chord was taken while the app was closed: fall back to the defaults rather than having none.
    console.warn('[PromptButton] saved shortcut unavailable; using the defaults');
    settings = { ...settings, shortcut: null };
    saveSettings(settings);
    registerShortcuts();
    buildTray();
  }

  // First run: setup. Later runs: only if the one required permission is gone (revoked, or reset by
  // an update), straight to the screen that fixes it. A relaunch from setup returns to where it was.
  const resume = process.argv.find((a) => a.startsWith('--pmp-setup='))?.slice('--pmp-setup='.length);
  if (resume) {
    const [view, where] = resume.split(':');
    if (view === 'onboarding') openSetup('onboarding', { step: where as OnboardingStep });
    else openSetup('settings', { pane: where as SetupPane });
  } else if (settings.onboarded < ONBOARDING_VERSION) openSetup('onboarding');
  else if (!hasRequired(permissions)) openSetup('settings', { pane: 'permissions', revoked: true, updatedFrom });

  // Scriptable triggers for testing and for buttons that are not keyboards:
  //   kill -USR2 <pid>  → improve the focused field (same as the hotkey)
  //   kill -USR1 <pid>  → insert the finished rewrite (same as the arrow / ⌘↵)
  process.on('SIGUSR2', () => void trigger());
  process.on('SIGUSR1', () => {
    if (state.phase === 'done' && current?.text) void accept(current.text);
  });

  ipcMain.handle('pb:getState', () => state);
  ipcMain.on('pb:action', (_event, action: RendererAction) => void handleAction(action));
  ipcMain.handle('pb:voice', (_event, transcript: string, typed: string, questionIndex: number) =>
    handleVoice(String(transcript ?? ''), String(typed ?? ''), Number(questionIndex) || 0),
  );
  ipcMain.on('pb:resize', (_event, height: number) => fitPanel(Number(height) || PANEL_HEIGHT));
  // Transparent areas of the window must not swallow clicks meant for the app underneath.
  ipcMain.on('pb:mouse', (_event, ignore: boolean) => win?.setIgnoreMouseEvents(Boolean(ignore), { forward: true }));
  // Dash: the box tells it what mood it is in; Dash tells us when the pointer is on its body and when it is pressed.
  ipcMain.on('pb:mood', (_event, mood: string) => { if (state.phase !== 'hidden') petMood(String(mood)); });
  ipcMain.on('pb:pet:hit', (event, over: boolean) => { if (event.sender === petWin?.webContents && !petDrag) petWin.setIgnoreMouseEvents(!over, { forward: true }); });
  ipcMain.on('pb:pet:down', (event) => { if (event.sender === petWin?.webContents) startPetDrag(); });
  ipcMain.on('pb:pet:up', (event) => { if (event.sender === petWin?.webContents) endPetDrag(true); });
  ipcMain.on('pb:pet:menu', (event) => { if (event.sender === petWin?.webContents) petMenu(); });
  ipcMain.handle('pb:setup:get', () => setupState());
  ipcMain.on('pb:setup:action', (_event, action: SetupAction) => void handleSetupAction(action));
  // The settings window takes the height of what it shows, like a macOS settings pane.
  ipcMain.on('pb:setup:resize', (_event, height: number) => {
    const h = Math.max(320, Math.min(760, Math.ceil(Number(height) || 0)));
    const [, current] = setupWin?.getContentSize() ?? [0, 0];
    if (setupWin && h !== current) setupWin.setContentSize(SETUP_WIDTH, h, IS_MAC);
  });

  const mode = localModelFrom(settings.apiKey) ? `local model ${localModelFrom(settings.apiKey)}` : settings.apiKey ? 'own key' : settings.account ? `account ${settings.account.email} via ${API_BASE}` : `developer key from ${resolveApiKey(null).source}`;
  console.log(`[PromptButton] Claude calls use: ${mode} (developer keys checked in env, ${dotEnvPaths().join(', ')})`);
  console.log(`[PromptButton] ready — ${hotkeyLabel()} (pid ${process.pid})`);

  updater = createUpdater({ bundle: OWN_BUNDLE, onChange: () => buildTray(), log: overlayLog });
  updater.start();
  // For testing and scripts: `First Try --pmp-update` installs a newer version at once, without the menu.
  if (process.argv.includes('--pmp-update')) void updater.check().then((status) => (status.phase === 'available' ? updater?.install() : undefined));
});

app.on('window-all-closed', () => {
  // Keep running in the menu bar.
});
app.on('will-quit', () => {
  endRun(); // a press still on screen when the app quits is written down too
  clearInterval(petCursorTimer);
  globalShortcut.unregisterAll();
  cancelDictation();
});
