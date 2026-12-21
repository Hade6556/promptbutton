import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { AccountScreen, AccountView, DictationEvent, PanelState, RendererAction, CompareView as Comparison } from '../shared';
import { blocks, inlineRuns, parseSections, type Block } from './format';
import { Dash } from './dash';
import type { Mood } from '../../src/mascot/dash';

const send = (action: Parameters<Window['pb']['send']>[0]) => window.pb.send(action);

function Icon({ d, size = 14 }: { d: preact.JSX.Element; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      {d}
    </svg>
  );
}
const ARROW = <path d="M5 12h14m-6-6 6 6-6 6" />;
const DOTS = (
  <>
    <circle cx="5" cy="12" r="1.6" fill="currentColor" stroke="none" />
    <circle cx="12" cy="12" r="1.6" fill="currentColor" stroke="none" />
    <circle cx="19" cy="12" r="1.6" fill="currentColor" stroke="none" />
  </>
);
const CLOSE = <path d="M18 6 6 18M6 6l12 12" />;
const REFRESH = <path d="M21 12a9 9 0 1 1-3-6.7M21 3v6h-6" />;
const MIC = (
  <>
    <path d="M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3Z" />
    <path d="M19 11a7 7 0 0 1-14 0M12 18v3" />
  </>
);

type Mic = 'off' | 'starting' | 'listening' | 'stopping';

/** Dictated words go after whatever was already typed, with one space between. */
const joinSpoken = (base: string, spoken: string) => (base.trim() && spoken ? `${base.trimEnd()} ${spoken}` : base + spoken);

/**
 * The loader comet: one colour, a smooth fade from tail to head. It is tiled from short dashes that
 * sit end to end on the box outline without overlapping (overlapping strokes add up their alpha and
 * show as bands). Each dash covers SEG_LEN % of the perimeter and starts SEG_LEN % further ahead than
 * the one behind it, via a negative delay on the same 6 s animation, so the comet moves as one piece.
 * Keep LAP_S in sync with the animation duration on `.progress .orbit`.
 */
const LAP_S = 6;
const SEGMENTS = 24;
const SEG_LEN = 1.25; // % of the perimeter; the comet spans SEGMENTS × SEG_LEN = 30 %
const COMET = Array.from({ length: SEGMENTS }, (_, i) => {
  const t = (i + 1) / SEGMENTS; // 0 → tail end, 1 → head
  return {
    opacity: +(0.9 * t ** 2.2).toFixed(3),
    delay: +(-(i * SEG_LEN * LAP_S) / 100).toFixed(4),
  };
});

function Line({ text }: { text: string }) {
  return (
    <>
      {inlineRuns(text).map((run, i) => {
        switch (run.kind) {
          case 'assumed':
            return (
              <span class="assumed" key={i} title="A default the rewriter chose — change it if it is wrong">
                assumed
              </span>
            );
          case 'placeholder':
            return (
              <span class="ph" key={i} title="Only you know this — fill it in">
                {run.text}
              </span>
            );
          case 'bold':
            return <b key={i}>{run.text}</b>;
          default:
            return run.text;
        }
      })}
    </>
  );
}

function BlockView({ block }: { block: Block }) {
  if (block.kind === 'p') {
    return (
      <p>
        <Line text={block.text} />
      </p>
    );
  }
  const items = block.items.map((item, i) => (
    <li key={i}>
      <Line text={item} />
    </li>
  ));
  return block.kind === 'ol' ? <ol>{items}</ol> : <ul>{items}</ul>;
}

/**
 * The rewrite, as sections when it is a master prompt (XML tags or "Role:" labels), otherwise as
 * plain text. While streaming, the box follows the text; when done it scrolls back to the top.
 */
export function usageLine(a: AccountView): string {
  if (a.held) return 'Paused while a payment question is open. Reply to our email to sort it out.';
  if (a.plan === 'pro') {
    const resets = new Date((a.resetsAt ?? 0) * 1000).toLocaleDateString('en-GB', { day: 'numeric', month: 'long' });
    return `${a.percentUsed}% of this month's allowance used. Resets ${resets}.`;
  }
  return `${a.percentUsed}% of the free trial used.`;
}

/** Sign-in, plan and usage, or the own-key fallback. The text field below the card does the typing. */
function AccountCard({ screen, error }: { screen: AccountScreen; error?: string }) {
  const send = (action: RendererAction) => window.pb.send(action);
  const a = screen.account;
  const off = Boolean(screen.working);
  return (
    <div class="account">
      {error && <p class="line error">{error}</p>}
      {screen.mode === 'signin' && (
        <>
          <p class="line">Sign in to start. We email you a 6-digit code, no password needed.</p>
          <div class="acct-actions">
            <button type="button" class="link" disabled={off} onClick={() => send({ type: 'ownKeyMode', on: true })}>
              Use my own Anthropic key instead
            </button>
          </div>
        </>
      )}
      {screen.mode === 'code' && (
        <>
          <p class="line">
            We sent a code to <strong>{screen.email}</strong>. It expires in 10 minutes.
          </p>
          <div class="acct-actions">
            <button type="button" class="link" disabled={off} onClick={() => send({ type: 'requestCode', email: screen.email ?? '' })}>
              Send a new code
            </button>
            <button type="button" class="link" disabled={off} onClick={() => send({ type: 'changeEmail' })}>
              Use a different email
            </button>
          </div>
        </>
      )}
      {screen.mode === 'ownKey' && (
        <>
          <p class="line">Your own Anthropic key is used directly, and Anthropic bills you for the usage.{screen.hasOwnKey ? ' A key is saved.' : ''}</p>
          <div class="acct-actions">
            {screen.hasOwnKey && (
              <button type="button" class="link" onClick={() => send({ type: 'saveOwnKey', key: null })}>
                Remove the saved key
              </button>
            )}
            <button type="button" class="link" onClick={() => send({ type: 'ownKeyMode', on: false })}>
              {a ? 'Back to my account' : 'Sign in instead'}
            </button>
          </div>
        </>
      )}
      {screen.mode === 'account' && (
        <>
          <div class="acct-head">
            <span class="acct-email">{screen.email}</span>
            {a && <span class={`plan ${a.plan}`}>{a.plan === 'pro' ? 'Pro' : 'Free trial'}</span>}
          </div>
          {a && (
            <>
              <div class="meter" role="progressbar" aria-label="Allowance used" aria-valuemin={0} aria-valuemax={100} aria-valuenow={a.percentUsed}>
                <span class={a.percentUsed >= 90 ? 'high' : ''} style={{ width: `${a.percentUsed}%` }} />
              </div>
              <p class="line meta">{usageLine(a)}</p>
            </>
          )}
          {screen.hasOwnKey && <p class="line meta">Your own Anthropic key is saved and used first, so presses do not count against this plan.</p>}
          {screen.note && <p class="line meta">{screen.note}</p>}
          <div class="acct-actions">
            {a?.canUpgrade && (
              <button type="button" class="opt primary" disabled={off} onClick={() => send({ type: 'upgrade' })}>
                Upgrade to Pro
              </button>
            )}
            {a?.canManage && (
              <button type="button" class="opt" disabled={off} onClick={() => send({ type: 'manageBilling' })}>
                Manage subscription
              </button>
            )}
            <button type="button" class="opt" disabled={off} onClick={() => send({ type: 'signOut' })}>
              Sign out
            </button>
          </div>
        </>
      )}
    </div>
  );
}

/**
 * Blind comparison: two answers, one to the user's own draft and one to First Try's prompt, without labels
 * until the user has picked. The order was chosen at random in main, which keeps the key until the pick.
 */
function CompareView({ compare }: { compare: Comparison }) {
  const revealed = compare.status === 'revealed';
  const label = (i: 0 | 1) => (revealed ? (i === compare.draftIs ? 'Your draft' : 'First Try’s prompt') : `Answer ${i + 1}`);
  const say = (() => {
    switch (compare.status) {
      case 'loading':
        return 'Writing two answers: one to your draft, one to First Try’s prompt. You pick first, then you see which is which.';
      case 'ready':
        return 'Which answer is better? Pick before you find out which is which.';
      case 'revealed':
        return compare.result === 'rewrite'
          ? 'You picked the answer to First Try’s prompt.'
          : compare.result === 'original'
            ? 'You picked the answer to your own draft. Keep your draft, or insert the prompt anyway.'
            : 'You found them about the same.';
      default:
        return `Could not get both answers: ${compare.error ?? 'something went wrong'}. Your prompt is unchanged.`;
    }
  })();
  return (
    <div class="compare">
      <p class={compare.status === 'error' ? 'compare-say error' : 'compare-say'} role="status">
        {say}
      </p>
      {compare.status !== 'error' && (
        <div class="pair">
          {([0, 1] as const).map((i) => (
            <section key={i} class={compare.picked === i ? 'answer picked' : 'answer'} aria-label={label(i)}>
              <h3 class="answer-label">
                {label(i)}
                {compare.picked === i && <span class="answer-mark"> (your pick)</span>}
              </h3>
              <div class="answer-text" tabIndex={0}>
                {compare.answers[i] || (compare.status === 'loading' ? 'Writing…' : '')}
              </div>
              {compare.cut[i] && <p class="answer-cut">Cut at the length limit both answers share.</p>}
            </section>
          ))}
        </div>
      )}
      {compare.status !== 'error' && <p class="compare-note">Both answers come from the same model, with the same settings and length limit.</p>}
    </div>
  );
}

function ResultView({ text, streaming }: { text: string; streaming: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const [edge, setEdge] = useState<'none' | 'top' | 'middle' | 'bottom'>('none');

  /** Which edges have more content beyond them, for the scroll edge fade. */
  function measure() {
    const el = ref.current;
    if (!el) return;
    const overflow = el.scrollHeight - el.clientHeight;
    if (overflow <= 2) return setEdge('none');
    const atTop = el.scrollTop <= 2;
    const atBottom = el.scrollTop >= overflow - 2;
    setEdge(atTop ? 'top' : atBottom ? 'bottom' : 'middle');
  }

  // Follow the stream only while the reader stays at the bottom. Scrolling up hands control to them.
  const follow = useRef(true);
  const wasStreaming = useRef(false);
  function onScroll() {
    const el = ref.current;
    if (el && streaming) follow.current = el.scrollTop >= el.scrollHeight - el.clientHeight - 24;
    measure();
  }
  function onWheel(e: WheelEvent) {
    if (streaming && e.deltaY < 0) follow.current = false;
  }

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (streaming) {
      if (!wasStreaming.current) follow.current = true; // a new run starts following again
      if (follow.current) el.scrollTop = el.scrollHeight;
    } else if (wasStreaming.current && follow.current) {
      el.scrollTop = 0; // finished while following: show the prompt from its start
    }
    wasStreaming.current = streaming;
    measure();
  }, [text, streaming]);

  const sections = parseSections(text);
  if (!sections) {
    return (
      <div class="line result" ref={ref} data-edge={edge} onScroll={onScroll} onWheel={onWheel}>
        {text}
        {streaming && <span class="caret" />}
      </div>
    );
  }
  return (
    <div class="line result rich" ref={ref} data-edge={edge} onScroll={onScroll} onWheel={onWheel}>
      {sections.map((s, i) => (
        <section class="sec" key={i}>
          {s.label && <span class="sec-label">{s.label}</span>}
          {blocks(s.body).map((b, j) => (
            <BlockView block={b} key={j} />
          ))}
          {streaming && i === sections.length - 1 && <span class="caret" />}
        </section>
      ))}
    </div>
  );
}

/**
 * One box. Above the field: the single thing you need to know right now (a question, the
 * rewrite, a status). In the field: your answer or a change. The arrow does the next step.
 */
export function Panel() {
  // Platform-specific styling (Windows paints a solid panel: no blur behind transparent windows there).
  document.documentElement.dataset.platform = window.pb.platform;
  const [state, setState] = useState<PanelState>({ phase: 'hidden' });
  /** The last state seen, for comparisons inside the long-lived state listener. */
  const stateRef = useRef<PanelState>({ phase: 'hidden' });
  const [text, setText] = useState('');
  const [qIndex, setQIndex] = useState(0);
  const [answers, setAnswers] = useState<Record<number, string>>({});
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const busyRef = useRef(false);

  // Voice input. While listening, the live transcript shows in the field (after anything typed
  // before the mic went on). When listening ends — on a pause, the mic button or ↵ — the words are
  // interpreted against what the box shows and acted on at once; the "heard" line offers Undo.
  const [mic, setMic] = useState<Mic>('off');
  const [level, setLevel] = useState(0);
  const [micNote, setMicNote] = useState<string | null>(null);
  const [understanding, setUnderstanding] = useState(false);
  const [heard, setHeard] = useState<{ text: string; undoable: boolean } | null>(null);
  const spokenBase = useRef('');
  const onSpokenRef = useRef<(spoken: string, typed: string) => void>(() => {});

  useEffect(
    () =>
      window.pb.onDictation((event: DictationEvent) => {
        switch (event.type) {
          case 'listening':
            setMic((m) => (m === 'starting' ? 'listening' : m));
            return;
          case 'stopping':
            setMic('stopping');
            return;
          case 'level':
            setLevel(event.level);
            return;
          case 'partial':
            setText(joinSpoken(spokenBase.current, event.text));
            return;
          case 'final':
            setMic('off');
            setLevel(0);
            setText(joinSpoken(spokenBase.current, event.text));
            if (event.text.trim()) onSpokenRef.current(event.text.trim(), spokenBase.current);
            else requestAnimationFrame(() => inputRef.current?.focus());
            return;
          case 'error':
            setMic('off');
            setLevel(0);
            setMicNote(event.error);
            return;
        }
      }),
    [],
  );

  function toggleMic() {
    if (understanding) return;
    if (mic === 'off') {
      spokenBase.current = text;
      setMicNote(null);
      setHeard(null);
      setMic('starting');
      send({ type: 'dictate', on: true });
    } else if (mic !== 'stopping') {
      setMic('stopping');
      send({ type: 'dictate', on: false });
    }
  }

  useEffect(() => {
    void window.pb.getState().then(setState);
    return window.pb.onState((next) => {
      setState(next);
      if (next.phase === 'asking') {
        setQIndex(0);
        setAnswers({});
      }
      // Leaving the account screen, or moving between its steps, starts with an empty field.
      if (next.phase !== 'settings' || next.accountScreen?.mode !== stateRef.current.accountScreen?.mode) setText('');
      stateRef.current = next;
      if (next.phase === 'hidden') {
        // Main stops the helper when the panel closes; reset the button with it.
        setMic('off');
        setLevel(0);
        setMicNote(null);
        setHeard(null);
        setUnderstanding(false);
      }
      requestAnimationFrame(() => inputRef.current?.focus());
    });
  }, []);

  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const report = () => window.pb.resize(root.getBoundingClientRect().height);
    const observer = new ResizeObserver(report);
    observer.observe(root);
    report();
    return () => observer.disconnect();
  }, [state.phase, qIndex]);

  useEffect(() => {
    const onMove = (e: MouseEvent) => window.pb.setMouseThrough(!(e.target as HTMLElement | null)?.closest('.box'));
    const onLeave = () => window.pb.setMouseThrough(true);
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseleave', onLeave);
    return () => {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseleave', onLeave);
    };
  }, []);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        // First Esc stops listening; the next one closes the box. During a comparison it goes back to the prompt.
        if (mic === 'starting' || mic === 'listening') return toggleMic();
        if (stateRef.current.phase === 'done' && stateRef.current.compare) return send({ type: 'endCompare' });
        send({ type: 'cancel' });
      }
      if (e.key !== 'Enter' || e.isComposing) return;
      // ⌘↵ anywhere. Plain ↵ too when the field does not have the cursor (it loses it while the box
      // is working, because a disabled field cannot hold focus), unless a button or link has it.
      const on = e.target instanceof HTMLElement ? e.target : null;
      const control = on?.closest('input, textarea, button, a, [role="button"]');
      // Not on an error or a passing notice, where plain ↵ never did anything and should not start to.
      const now = stateRef.current;
      const plain = !control && !busyRef.current && now.phase !== 'error' && (now.phase !== 'notice' || Boolean(now.offerForcePaste));
      if (e.metaKey || e.ctrlKey || plain) {
        e.preventDefault();
        finish();
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  // The field is disabled while the box works, and a disabled field drops the cursor. Put it back as
  // soon as nothing else holds it, so typing and ↵ go to the box without a click.
  useEffect(() => {
    if (!busyRef.current && document.activeElement === document.body) inputRef.current?.focus();
  });

  if (state.phase === 'hidden') return null;

  const comparing = state.phase === 'done' ? (state.compare ?? null) : null;
  const busy =
    state.phase === 'capturing' ||
    state.phase === 'analyzing' ||
    state.phase === 'rewriting' ||
    understanding ||
    Boolean(state.talking) ||
    comparing?.status === 'loading' ||
    (state.phase === 'settings' && Boolean(state.accountScreen?.working));
  busyRef.current = busy;
  const questions = state.report?.questions ?? [];
  const question = state.phase === 'asking' ? questions[qIndex] : undefined;
  const replies = state.phase === 'replies' ? (state.assist?.replies ?? []) : [];
  const app = state.appName ?? 'the app';

  /** Submit the answers gathered so far and rewrite. */
  function rewriteWithAnswers(extra: Record<number, string> = answers) {
    send({
      type: 'answers',
      answers: questions.map((q, i) => ({ question: q.question, answer: (extra[i] ?? '').trim() })).filter((a) => a.answer),
    });
  }

  function answer(value: string) {
    const next = { ...answers, [qIndex]: value };
    setAnswers(next);
    setText('');
    if (qIndex + 1 < questions.length) setQIndex(qIndex + 1);
    else rewriteWithAnswers(next);
  }

  /**
   * Spoken words, once listening ends: ask main what they mean here, then act at once through the
   * same paths as the keyboard. A snapshot is taken first wherever the change can be undone.
   */
  async function onSpoken(spoken: string, typed: string) {
    setUnderstanding(true);
    setMicNote(null);
    const result = await window.pb.interpretVoice(spoken, typed, qIndex);
    setUnderstanding(false);
    if (!result.ok) {
      // Nothing is lost: the words stay in the field to edit or send with ↵.
      setMicNote('Could not work out what to do — your words are in the box. Edit them, or ↵.');
      requestAnimationFrame(() => inputRef.current?.focus());
      return;
    }
    const intent = result.value;
    const said = (s: string) => s || joinSpoken(typed, spoken);
    const show = (undoable: boolean) => setHeard({ text: intent.heard || spoken, undoable });
    setText('');

    if (intent.intent === 'command') {
      switch (intent.command) {
        case 'insert':
          if (state.phase === 'done' && state.text) return send({ type: 'accept', text: state.text });
          if (state.phase === 'replies' && replies[0]) return send({ type: 'reply', text: replies[0].text });
          return finish();
        case 'undo':
          setHeard(null);
          return send({ type: 'undoVoice' });
        case 'skip':
          show(true);
          send({ type: 'voiceSnapshot' });
          return rewriteWithAnswers();
        case 'cancel':
          return send({ type: 'cancel' });
        case 'start_over':
        case 'rescan':
          return send({ type: 'refresh' });
        default:
          return;
      }
    }

    switch (intent.intent) {
      case 'edit_prompt':
        if (state.phase === 'done') {
          // Spoken words about the prompt go to the same chat as typed ones: the editor revises,
          // defends or answers, and its reply (with Undo after a change) shows above the field.
          setHeard(null);
          return send({ type: 'chat', text: said(intent.instruction) });
        }
        if (state.phase === 'asking') return answer(said(intent.instruction || intent.text));
        show(true);
        send({ type: 'voiceSnapshot' });
        return send({ type: 'voiceDraft', text: said(intent.instruction || intent.text) });

      case 'answer_questions': {
        if (state.phase !== 'asking') {
          show(true);
          send({ type: 'voiceSnapshot' });
          return send({ type: 'voiceDraft', text: said(intent.text) });
        }
        const merged = { ...answers };
        for (const a of intent.answers) if (a.index >= 0 && a.index < questions.length) merged[a.index] = a.answer;
        const picked = intent.pick !== null ? question?.suggestions[intent.pick] : undefined;
        if (picked && !merged[qIndex]) merged[qIndex] = picked;
        if (Object.keys(merged).length === Object.keys(answers).length && intent.text) merged[qIndex] = intent.text;
        setAnswers(merged);
        // Go to the next question still open; when none is left, rewrite.
        const open = questions.findIndex((_, i) => !merged[i]?.trim());
        if (open >= 0) {
          setHeard({ text: intent.heard || spoken, undoable: false });
          return setQIndex(open);
        }
        show(true);
        send({ type: 'voiceSnapshot' });
        return rewriteWithAnswers(merged);
      }

      case 'reply': {
        const picked = intent.pick !== null ? replies[intent.pick]?.text : undefined;
        const reply = intent.text || picked || joinSpoken(typed, spoken);
        if (state.phase === 'replies') return send({ type: 'reply', text: reply });
        show(true);
        send({ type: 'voiceSnapshot' });
        return send({ type: 'voiceDraft', text: reply });
      }

      case 'new_draft':
        show(true);
        send({ type: 'voiceSnapshot' });
        return send({ type: 'voiceDraft', text: said(intent.text) });
    }
  }
  onSpokenRef.current = (spoken, typed) => void onSpoken(spoken, typed);

  /** The arrow / ⌘↵: the obvious next step for the current phase. */
  function finish() {
    // ↵ while listening: stop now; the words are then interpreted and acted on.
    if (mic === 'starting' || mic === 'listening') return toggleMic();
    if (mic === 'stopping' || understanding) return;
    setHeard(null);
    const typed = text.trim();
    switch (state.phase) {
      case 'asking':
        return typed ? answer(typed) : rewriteWithAnswers();
      case 'done':
        if (comparing) {
          // ↵ after the reveal inserts First Try's prompt; before the pick it does nothing, so a stray key cannot choose.
          if (comparing.status === 'revealed') return state.text && send({ type: 'accept', text: state.text });
          if (comparing.status === 'error') return send({ type: 'endCompare' });
          return;
        }
        if (typed) {
          send({ type: 'chat', text: typed });
          setText('');
          return;
        }
        return state.text && send({ type: 'accept', text: state.text });
      case 'ready':
        if (typed) {
          send({ type: 'improveAnyway', note: typed });
          setText('');
          return;
        }
        return send({ type: 'cancel' });
      case 'replies':
        return typed ? send({ type: 'reply', text: typed }) : undefined;
      case 'notice':
        return state.offerForcePaste ? send({ type: 'forcePaste' }) : send({ type: 'cancel' });
      case 'error':
        return send({ type: 'openSettings' });
      case 'settings': {
        const screen = state.accountScreen;
        if (!screen || screen.working || !typed) return;
        if (screen.mode === 'ownKey') return typed.startsWith('sk-ant-') || /^ollama:\S+$/.test(typed) ? send({ type: 'saveOwnKey', key: typed }) : undefined;
        if (screen.mode === 'signin') return send({ type: 'requestCode', email: typed });
        if (screen.mode === 'code') return typed.replace(/\D/g, '').length === 6 ? send({ type: 'verifyCode', code: typed }) : undefined;
        return;
      }
    }
  }

  const placeholder = (() => {
    if (mic === 'starting') return 'Starting the microphone…';
    if (mic === 'listening') return 'Listening… pause when you’re done';
    if (understanding) return 'Understanding…';
    if (state.talking) return 'Thinking it over…';
    if (micNote) return micNote;
    switch (state.phase) {
      case 'capturing':
        return 'Reading the screen…';
      case 'analyzing':
        return `Reading ${app}…`;
      case 'rewriting':
        return 'Rewriting…';
      case 'asking':
        return question ? (state.pet ? 'Type an answer' : 'Type an answer, or pick one above') : '';
      case 'done':
        return state.pet ? 'Change it, or ↵ to insert' : `Tell me what to change, or ↵ to insert into ${app}`;
      case 'ready':
        return state.pet ? 'Change it anyway, or ↵' : 'Say what to change anyway, or ↵ to close';
      case 'replies':
        return state.pet ? 'Pick one or type, then ↵' : 'Pick a reply above or type your own, ↵ to put it in the box';
      case 'settings': {
        const screen = state.accountScreen;
        if (screen?.working) return 'One moment…';
        if (screen?.mode === 'ownKey') return screen.hasOwnKey ? 'Paste a new key to replace the saved one' : 'Paste your Anthropic API key (sk-ant-…), or ollama:<model> for a local model';
        if (screen?.mode === 'code') return 'Enter the 6-digit code, then ↵';
        return 'Your email address, then ↵';
      }
      default:
        return '';
    }
  })();

  const line = (() => {
    switch (state.phase) {
      case 'asking':
        return question ? (
          <p class="line">
            {question.question}
            {questions.length > 1 && <span class="n"> {qIndex + 1}/{questions.length}</span>}
          </p>
        ) : null;
      case 'rewriting':
        return state.text ? <ResultView text={state.text} streaming /> : null;
      case 'done':
        if (state.compare) return <CompareView compare={state.compare} />;
        return (
          <>
            <ResultView text={state.text ?? ''} streaming={false} />
            {state.compareOffer === 'intro' && (
              <p class="offer">Not sure it is better? Compare blind: you get two answers, one to your draft and one to this prompt, and pick one before you see which is which.</p>
            )}
          </>
        );
      case 'ready':
        return (
          <div class="line">
            <p class="ready-title">This prompt is already good enough.</p>
            {state.readyReason && <p class="ready-reason">{state.readyReason}</p>}
          </div>
        );
      case 'replies':
        return state.assist ? (
          <div class="line">
            <p class="summary">{state.assist.summary}</p>
            {state.assist.asks.length > 0 && (
              <ul class="asks">
                {state.assist.asks.map((a) => (
                  <li key={a}>{a}</li>
                ))}
              </ul>
            )}
          </div>
        ) : null;
      case 'error':
        return <p class="line error">{state.error}</p>;
      case 'notice':
        return <p class="line">{state.notice}</p>;
      case 'settings':
        return state.accountScreen ? <AccountCard screen={state.accountScreen} error={state.error} /> : state.error ? <p class="line error">{state.error}</p> : null;
      default:
        return null;
    }
  })();

  // Dash, at the head of the composer, says what the box is doing: thinking while it works, curious
  // when it has a question, pleased when the prompt is ready, worried on an error, and watching while you
  // type or talk. An error raised inside Settings counts as an error too.
  const mood: Mood = busy
    ? 'thinking'
    : state.phase === 'error' || Boolean(state.error)
      ? 'oops'
      : mic !== 'off' || (text.trim() !== '' && state.phase !== 'done')
        ? 'watching'
        : state.phase === 'asking' || state.phase === 'replies' || state.phase === 'notice'
          ? 'curious'
          : state.phase === 'done' || state.phase === 'ready'
            ? 'done'
            : 'idle';

  // Dash on the desktop wears the same mood.
  useEffect(() => {
    window.pb.setMood(mood);
  }, [mood]);

  const showField = state.phase !== 'notice' && state.phase !== 'error' && !comparing && !(state.phase === 'settings' && state.accountScreen?.mode === 'account');
  // Voice is an input like the keyboard: available wherever the field takes text, except the API-key field.
  // Voice uses macOS speech recognition; other systems get the keyboard only for now.
  const showMic = window.pb.platform === 'darwin' && showField && state.phase !== 'settings' && (!busy || mic !== 'off');
  const options = [
    ...(state.phase === 'done' && !comparing && state.compareOffer
      ? [
          <button type="button" class="opt" key="compare" onClick={() => send({ type: 'compare' })}>
            Compare blind
          </button>,
        ]
      : []),
    ...(comparing?.status === 'ready'
      ? [
          <button type="button" class="opt" key="pick-1" onClick={() => send({ type: 'pick', choice: 0 })}>
            Answer 1 is better
          </button>,
          <button type="button" class="opt" key="pick-2" onClick={() => send({ type: 'pick', choice: 1 })}>
            Answer 2 is better
          </button>,
          <button type="button" class="opt" key="pick-same" onClick={() => send({ type: 'pick', choice: 'same' })}>
            About the same
          </button>,
        ]
      : []),
    ...(comparing?.status === 'revealed'
      ? [
          <button type="button" class="opt" key="insert" onClick={() => state.text && send({ type: 'accept', text: state.text })}>
            Insert First Try’s prompt
          </button>,
          <button type="button" class="opt" key="keep" onClick={() => send({ type: 'cancel' })}>
            Keep my draft
          </button>,
          <button type="button" class="opt" key="back" onClick={() => send({ type: 'endCompare' })}>
            Back to the prompt
          </button>,
        ]
      : []),
    ...(comparing?.status === 'error'
      ? [
          <button type="button" class="opt" key="back" onClick={() => send({ type: 'endCompare' })}>
            Back to the prompt
          </button>,
        ]
      : []),
    ...(state.phase === 'ready'
      ? [
          <button type="button" class="opt" key="improve-anyway" onClick={() => send({ type: 'improveAnyway' })}>
            Improve it anyway
          </button>,
        ]
      : []),
    ...(question?.suggestions ?? []).map((s) => (
      <button type="button" class="opt" key={`q-${s}`} onClick={() => answer(s)}>
        {s}
      </button>
    )),
    ...replies.map((r) => (
      <button
        type="button"
        class="opt"
        key={`r-${r.label}`}
        title={r.text}
        onClick={() => {
          setText(r.text);
          inputRef.current?.focus();
        }}
      >
        {r.label}
      </button>
    )),
  ];

  return (
    <div class="wrap" ref={rootRef}>
      <div class="box" data-phase={state.phase} data-pet={state.pet ? '' : undefined}>
        <svg class={busy ? 'progress on' : 'progress'} role={busy ? 'progressbar' : undefined} aria-label={busy ? 'Working' : undefined} aria-hidden={!busy}>
          {COMET.map((seg, i) => (
            <rect
              key={i}
              class={i === COMET.length - 1 ? 'orbit head' : 'orbit'}
              pathLength="100"
              style={{ opacity: seg.opacity, animationDelay: `${seg.delay}s` }}
            />
          ))}
        </svg>
        {/* Content: what the box is saying, and the answers to it directly beneath. Keyed so a new
            phase fades in, while streaming (rewriting → done) keeps the same node. */}
        {(line || options.length > 0) && (
          <div class="content stage" key={state.phase === 'rewriting' || state.phase === 'done' ? 'result' : state.phase}>
            {line}
            {options.length > 0 && <div class="opts">{options}</div>}
          </div>
        )}
        {/* What voice just did, with a way back. Sits on the composer's top edge, same inset. */}
        {state.rate && (
          <div class="heard" role="group" aria-label="Rate the last prompt">
            <span class="heard-text">Did the last prompt get you a better answer?</span>
            <button type="button" class="heard-undo" onClick={() => send({ type: 'rate', up: true })}>
              Yes
            </button>
            <button type="button" class="heard-undo" onClick={() => send({ type: 'rate', up: false })}>
              No
            </button>
          </div>
        )}
        {heard && (
          <div class="heard" role="status">
            <Icon d={MIC} size={12} />
            <span class="heard-text">{heard.text}</span>
            {heard.undoable && (
              <button
                type="button"
                class="heard-undo"
                onClick={() => {
                  setHeard(null);
                  send({ type: 'undoVoice' });
                }}
              >
                Undo
              </button>
            )}
          </div>
        )}
        {/* The chat about the prompt: what the user said, and the editor's answer. After a defence the
            user decides; after a change, Undo puts the previous prompt back. */}
        {state.chat && (state.phase === 'done' || state.phase === 'rewriting') && (
          <div class="talk" role="status" aria-live="polite">
            <p class="talk-you">{state.chat.user}</p>
            {state.chat.reply && <p class="talk-reply">{state.chat.reply}</p>}
            {state.phase === 'done' && state.chat.action === 'defend' && (
              <div class="opts">
                <button type="button" class="opt" onClick={() => send({ type: 'chatDecision', change: true })}>
                  Change it anyway
                </button>
                <button type="button" class="opt" onClick={() => send({ type: 'chatDecision', change: false })}>
                  Keep it
                </button>
              </div>
            )}
            {state.phase === 'done' && state.chat.action === 'revise' && (
              <button type="button" class="heard-undo talk-undo" onClick={() => send({ type: 'undoVoice' })}>
                Undo
              </button>
            )}
          </div>
        )}
        {/* Composer: the field and every control on one row, one baseline. */}
        <div class="composer">
          {/* With Dash on the desktop the box is its thought: Dash is outside, not in here. */}
          {!state.pet && <Dash mood={mood} size={26} />}
          {showField ? (
            <input
              ref={inputRef}
              // Preact's input typing is a discriminated union per `type`; the runtime value is what matters here.
              type={(state.phase === 'settings' && state.accountScreen?.mode === 'ownKey' ? 'password' : 'text') as 'text'}
              inputMode={state.phase === 'settings' && state.accountScreen?.mode === 'code' ? 'numeric' : undefined}
              value={text}
              disabled={busy}
              placeholder={placeholder}
              aria-label={placeholder || 'Message'}
              class={['field', busy && 'shimmer', mic !== 'off' && 'listening', micNote && mic === 'off' && 'note'].filter(Boolean).join(' ')}
              autocomplete="off"
              spellcheck={false}
              onInput={(e) => {
                setText((e.currentTarget as HTMLInputElement).value);
                setHeard(null);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.metaKey && !e.ctrlKey) {
                  e.preventDefault();
                  finish();
                }
              }}
            />
          ) : (
            <span class="field-spacer" />
          )}
          <div class="controls">
            {showMic && (
              <button
                type="button"
                class={mic === 'off' ? 'icon mic' : 'icon mic live'}
                aria-label={mic === 'off' ? 'Dictate' : 'Stop dictating'}
                aria-pressed={mic !== 'off'}
                title={mic === 'off' ? 'Dictate — speak instead of typing' : 'Stop dictating (esc)'}
                style={{ '--level': mic === 'listening' ? level.toFixed(2) : '0' }}
                onClick={toggleMic}
              >
                <Icon d={MIC} size={14} />
              </button>
            )}
            {/* Beside Dash the box keeps to what the prompt needs: Settings is in Dash's menu and the menu bar, and esc, the shortcut or a click on Dash closes it. */}
            {!state.pet && (
              <button type="button" class="icon" aria-label="Settings" title="Settings" onClick={() => send({ type: 'openSettings' })}>
                <Icon d={DOTS} size={14} />
              </button>
            )}
            {!busy && state.phase !== 'settings' && (
              <button type="button" class="icon" aria-label="Scan again" title="Scan again (ignore cached result)" onClick={() => send({ type: 'refresh' })}>
                <Icon d={REFRESH} size={13} />
              </button>
            )}
            {!state.pet && (
              <button type="button" class="icon" aria-label="Close" title="Close (esc)" onClick={() => send({ type: 'cancel' })}>
                <Icon d={CLOSE} size={13} />
              </button>
            )}
            {!(state.phase === 'settings' && state.accountScreen?.mode === 'account') && (
              <button type="button" class="go" aria-label={state.phase === 'done' && !text.trim() ? `Insert into ${app}` : 'Continue'} title={state.phase === 'done' && !text.trim() ? `Insert into ${app} (↵)` : 'Continue (↵)'} disabled={busy} onClick={finish}>
              <Icon d={ARROW} size={14} />
            </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
