// Browser side of Call Santa.
//
// 0. The invitation: the AI-portrayal disclosure, the language, and (behind the scenes)
//    how the agent listens, thinks, speaks, and takes turns. The disclosure text comes
//    from the server, the same file the agent's greeting uses. The server checks every
//    choice before it uses it.
// 1. Get microphone (and optional camera) access with the Vonage Video Web SDK.
// 2. Ask our server for a session with those choices. It returns the browser's token only.
// 3. Join the routed Vonage Video session and publish.
// 4. Subscribe to the AI agent's stream, recognized by the role in its
//    connection data, and to nothing else.
// 5. Once its audio can play, tell the server so the agent greets you once.
// 6. Show the transcript signals the server sends: what Deepgram heard, and what
//    the agent said, plus how long each stage took before each reply.
// 7. Keep the AI-portrayal banner on screen, and make the still portrait glow while
//    his audio is playing. Nothing animates his face.
'use strict';

const $ = (id) => document.getElementById(id);
const ui = {
  setup: $('setup'),
  start: $('start'),
  useCamera: $('use-camera'),
  call: $('call'),
  publisher: $('publisher'),
  youPlaceholder: $('you-placeholder'),
  youLevel: $('you-level'),
  mutedBadge: $('muted-badge'),
  agentMedia: $('agent-media'),
  agentVideo: $('agent-video'),
  agentLevel: $('agent-level'),
  agentHearing: $('agent-hearing'),
  agentName: $('agent-name'),
  enableAudio: $('enable-audio'),
  mute: $('mute'),
  camera: $('camera'),
  leave: $('leave'),
  timeLeft: $('time-left'),
  stages: $('stages'),
  stagesDetails: $('stages-details'),
  echoNote: $('echo-note'),
  invitationLine: $('invitation-line'),
  guestName: $('guest-name'),
  guestLabel: $('guest-label'),
  setupPortrait: $('setup-portrait'),
  setupCredit: $('setup-credit'),
  santaStatus: $('santa-status'),
  bgSetup: $('bg-setup'),
  bgCall: $('bg-call'),
  lobbyPreview: $('lobby-preview'),
  lobby: $('lobby'),
  lobbyStatus: $('lobby-status'),
  leaveLobby: $('leave-lobby'),
  agentTag: $('agent-tag'),
  callPortrait: $('call-portrait'),
  agentTile: $('agent-tile'),
  language: $('opt-language'),
  keytermTags: $('keyterm-tags'),
  keytermInput: $('keyterm-input'),
  model: $('opt-model'),
  voice: $('opt-voice'),
  speed: $('opt-speed'),
  speedValue: $('speed-value'),
  pause: $('opt-pause'),
  words: $('opt-words'),
  wordsValue: $('words-value'),
  resetOptions: $('reset-options'),
  callSummary: $('call-summary'),
  transcript: $('transcript'),
  transcriptLines: $('transcript-lines'),
  status: $('status'),
  error: $('error'),
};

const END_MESSAGES = {
  left: 'Santa said goodbye. Merry Christmas!',
  user_stream_left: 'Your stream left the Vonage session, so the agent stopped.',
  max_duration: 'Santa had to go and get the sleigh ready. Merry Christmas!',
  idle_timeout: 'Santa said goodnight after a long silence.',
  ready_timeout: 'The call ended because the agent and browser never connected.',
  server_shutdown: 'The server shut down.',
  agent_exited: 'Santa left the call.',
  error: 'Santa left because of an error.',
};

let call = null; // the conversation in progress, if any

// --- Waiting room ------------------------------------------------------------------

const STORAGE_KEY = 'call-santa-options';
const PAUSE_LABELS = { quick: 'Quick', relaxed: 'Relaxed', patient: 'Patient' };
const LANGUAGE_LABELS = {
  en: ['In English', ''],
};
const room = { catalog: null, persona: null, keyterms: [] };

// The disclosure and portrait credit, as the server's app/persona.py defines them.
async function loadPersona() {
  try {
    room.persona = await api('/api/persona');
  } catch {
    return; // Start still works; the agent's spoken greeting carries the disclosure.
  }
  const { portrait, displayName } = room.persona;
  for (const img of [ui.setupPortrait, ui.callPortrait]) img.src = portrait.path;
  ui.setupCredit.textContent = portrait.credit;
  ui.agentName.textContent = 'Santa';
  ui.agentName.title = displayName;
  renderDisclosure();
}

// Who the host is, in one line, in the chosen language, and the tag on his frame.
function renderDisclosure() {
  const texts = room.persona?.languages;
  if (!texts) return;
  const language = selectedLanguage();
  ui.invitationLine.textContent = (texts[language] || texts.en).invitation;
  ui.invitationLine.lang = language;
  ui.agentTag.textContent = (texts[language] || texts.en).tag;
  ui.agentTag.lang = language;
}

function selectedLanguage() {
  return ui.language.querySelector('input:checked')?.value || 'en';
}

async function loadWaitingRoom() {
  let catalog;
  try {
    catalog = await api('/api/options');
  } catch (error) {
    // Not configured yet: Start shows the list of problems, as before.
    ui.stagesDetails.hidden = true;
    return;
  }
  room.catalog = catalog;
  if (catalog.agentMode === 'echo') {
    ui.stagesDetails.hidden = true;
    ui.language.closest('.field').hidden = true;
    ui.echoNote.hidden = false;
    return;
  }
  ui.language.replaceChildren(
    ...catalog.languages.map(({ code }) =>
      menuChoice('language', code, ...(LANGUAGE_LABELS[code] || [code])),
    ),
  );
  fillSelect(
    ui.model,
    catalog.openaiModels.map((m) => [m, m]),
  );
  fillSelect(
    ui.voice,
    catalog.voices.map((v) => [v.id, v.name]),
  );
  ui.pause.replaceChildren(
    ...Object.entries(catalog.limits.replyPauses).map(([value, secs]) =>
      radio('pause', value, PAUSE_LABELS[value] || value, `${secs}s`),
    ),
  );
  applyOptions({ ...catalog.defaults, ...savedOptions() });
}

// A choice on the evening's menu: a title and a line in italics.
function menuChoice(name, value, title, line) {
  const label = document.createElement('label');
  const input = document.createElement('input');
  Object.assign(input, { type: 'radio', name, value });
  const strong = document.createElement('strong');
  strong.textContent = title;
  const small = document.createElement('small');
  small.textContent = line || '';
  label.append(input, strong, small);
  return label;
}

function radio(name, value, text, note) {
  const label = document.createElement('label');
  const input = document.createElement('input');
  Object.assign(input, { type: 'radio', name, value });
  label.append(input, ` ${text} `);
  if (note) {
    const small = document.createElement('small');
    small.textContent = note;
    label.append(small);
  }
  return label;
}

function fillSelect(select, entries) {
  select.replaceChildren(
    ...entries.map(([value, text]) =>
      Object.assign(document.createElement('option'), { value, text }),
    ),
  );
}

function applyOptions(o) {
  const language =
    ui.language.querySelector(`input[value="${o.language}"]`) || ui.language.querySelector('input');
  if (language) language.checked = true;
  ui.guestName.value = o.guestName || '';
  room.keyterms = [...(o.keyterms || [])];
  renderKeyterms();
  ui.model.value = o.openaiModel;
  if (!ui.model.value) ui.model.selectedIndex = 0;
  ui.voice.value = o.voiceId;
  if (!ui.voice.value) ui.voice.selectedIndex = 0;
  ui.speed.value = o.voiceSpeed;
  ui.words.value = o.interruptMinWords;
  const pause =
    ui.pause.querySelector(`input[value="${o.replyPause}"]`) || ui.pause.querySelector('input');
  if (pause) pause.checked = true;
  renderOptionLabels();
  renderDisclosure();
}

function currentOptions() {
  return {
    language: selectedLanguage(),
    guestName: ui.guestName.value.trim().replace(/\s+/g, ' '),
    keyterms: room.keyterms,
    openaiModel: ui.model.value,
    voiceId: ui.voice.value,
    voiceSpeed: Number(ui.speed.value),
    interruptMinWords: Number(ui.words.value),
    replyPause: ui.pause.querySelector('input:checked')?.value || 'quick',
  };
}

function renderOptionLabels() {
  ui.speedValue.textContent = `${Number(ui.speed.value).toFixed(2).replace(/0$/, '')}×`;
  ui.wordsValue.textContent = ui.words.value;
}

function renderKeyterms() {
  for (const tag of ui.keytermTags.querySelectorAll('.tag')) tag.remove();
  for (const term of room.keyterms) {
    const tag = document.createElement('span');
    tag.className = 'tag';
    tag.textContent = term;
    const remove = Object.assign(document.createElement('button'), {
      type: 'button',
      textContent: '×',
      title: `Remove ${term}`,
    });
    remove.setAttribute('aria-label', `Remove ${term}`);
    remove.addEventListener('click', () => {
      room.keyterms = room.keyterms.filter((t) => t !== term);
      renderKeyterms();
      saveOptions();
    });
    tag.append(remove);
    ui.keytermTags.insertBefore(tag, ui.keytermInput);
  }
}

function addKeyterm() {
  const max = room.catalog?.limits.maxKeyterms || 20;
  const words = ui.keytermInput.value
    .split(',')
    .map((w) => w.trim())
    .filter(Boolean);
  for (const word of words) {
    if (!room.keyterms.includes(word) && room.keyterms.length < max) room.keyterms.push(word);
  }
  ui.keytermInput.value = '';
  renderKeyterms();
  saveOptions();
}

function savedOptions() {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY)) || {};
  } catch {
    return {};
  }
}

function saveOptions() {
  if (!room.catalog || room.catalog.agentMode === 'echo') return;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(currentOptions()));
  } catch {}
}

// The settings this call actually uses (as the server accepted them), shown in the room.
function renderCallSummary(options) {
  ui.callSummary.replaceChildren();
  if (!options || call?.agentMode === 'echo') return;
  const language =
    room.catalog?.languages.find((l) => l.code === options.language)?.name || options.language;
  const voice =
    [...ui.voice.options].find((o) => o.value === options.voiceId)?.text || options.voiceId;
  const terms = options.keyterms.length
    ? `, ${options.keyterms.length} keyterm${options.keyterms.length > 1 ? 's' : ''}`
    : '';
  const items = [
    ['listen', 'Moonshine', `${language}${terms}`],
    ['think', 'Llama 3.2 3B', `${options.openaiModel}, in character`],
    ['speak', 'Kokoro', `${voice}, ${options.voiceSpeed}×`],
    [
      'turns',
      'Turn-taking',
      `${PAUSE_LABELS[options.replyPause]} pause, ${options.interruptMinWords} words to interrupt`,
    ],
  ];
  for (const [kind, name, value] of items) {
    const item = document.createElement('li');
    item.className = kind;
    const label = document.createElement('strong');
    label.textContent = name;
    item.append(label, ` ${value}`);
    ui.callSummary.append(item);
  }
}

for (const el of [ui.model, ui.voice, ui.speed, ui.words, ui.guestName]) {
  el.addEventListener('input', () => {
    renderOptionLabels();
    saveOptions();
  });
}
ui.pause.addEventListener('change', saveOptions);
ui.language.addEventListener('change', () => {
  renderDisclosure();
  saveOptions();
});
ui.keytermInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' || event.key === ',') {
    event.preventDefault();
    addKeyterm();
  } else if (event.key === 'Backspace' && !ui.keytermInput.value && room.keyterms.length) {
    room.keyterms.pop();
    renderKeyterms();
    saveOptions();
  }
});
ui.keytermInput.addEventListener('blur', () => ui.keytermInput.value.trim() && addKeyterm());
ui.keytermTags.addEventListener('click', (event) => {
  if (event.target === ui.keytermTags) ui.keytermInput.focus();
});
ui.resetOptions.addEventListener('click', () => {
  localStorage.removeItem(STORAGE_KEY);
  if (room.catalog) applyOptions(room.catalog.defaults);
});

// --- Small helpers ---------------------------------------------------------------

function setStatus(text) {
  ui.status.textContent = text;
  console.info('[demo]', text);
}

function showError(message, problems = []) {
  ui.error.replaceChildren(document.createTextNode(message));
  if (problems.length) {
    const list = document.createElement('ul');
    for (const problem of problems) {
      const item = document.createElement('li');
      item.textContent = problem;
      list.append(item);
    }
    ui.error.append(list);
  }
  ui.error.hidden = false;
}

function clearError() {
  ui.error.hidden = true;
  ui.error.replaceChildren();
}

class ApiError extends Error {
  constructor(status, message, problems = []) {
    super(message);
    this.status = status;
    this.problems = problems;
  }
}

async function api(path, { method = 'GET', key, body, keepalive = false } = {}) {
  const headers = {};
  if (key) headers.Authorization = `Bearer ${key}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  let response;
  try {
    response = await fetch(path, {
      method,
      headers,
      keepalive,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, "Can't reach Santa's server. Check your internet connection and try again.");
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = data.detail;
    const message =
      typeof detail === 'string'
        ? detail
        : detail?.message || `Request failed (HTTP ${response.status})`;
    throw new ApiError(response.status, message, detail?.problems || []);
  }
  return data;
}

// Our server puts {"role": "user"} or {"role": "agent"} in each token's connection data.
function roleOf(connection) {
  try {
    return JSON.parse(connection.data || '{}').role ?? null;
  } catch {
    return null;
  }
}

// Turns the SDK's raw audio levels into a meter value and a "speaking" flag.
function levelTracker(meter) {
  let average = 0;
  let lastLoud = 0;
  return {
    update(level) {
      average = level > average ? level : 0.7 * average + 0.3 * level;
      const scaled = Math.min(1, Math.max(0, Math.log10(average) / 1.5 + 1));
      meter.value = scaled;
      if (scaled > 0.35) lastLoud = performance.now();
    },
    get speaking() {
      return performance.now() - lastLoud < 500;
    },
    reset() {
      average = 0;
      lastLoud = 0;
      meter.value = 0;
    },
  };
}

// Calls onLevel about ten times a second with the loudness of a stream's audio.
function measureAudioLevel(stream, onLevel) {
  if (!stream?.getAudioTracks().length) return () => {};
  const context = new AudioContext();
  const analyser = context.createAnalyser();
  analyser.fftSize = 1024;
  context.createMediaStreamSource(stream).connect(analyser);
  const samples = new Float32Array(analyser.fftSize);
  const timer = setInterval(() => {
    analyser.getFloatTimeDomainData(samples);
    let peak = 0;
    for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
    onLevel(peak);
  }, 100);
  return () => {
    clearInterval(timer);
    context.close();
  };
}

const youLevel = levelTracker(ui.youLevel);
const agentLevel = levelTracker(ui.agentLevel);

function preflightProblem() {
  if (!window.isSecureContext) {
    return 'Browsers only allow microphone access on secure pages. Open http://localhost:8000 on this computer, or serve the app over HTTPS.';
  }
  if (typeof OT === 'undefined') {
    return "The Vonage Video Web SDK didn't load from unpkg.com. Check your network or content blocker, then reload.";
  }
  if (OT.checkSystemRequirements() !== 1) {
    return "This browser isn't supported by the Vonage Video Web SDK. Try a current Chrome, Edge, Firefox, or Safari.";
  }
  return null;
}

function mediaErrorMessage(error) {
  switch (error.name) {
    case 'OT_USER_MEDIA_ACCESS_DENIED':
      return "Microphone access is blocked. Allow it in your browser's site settings (the icon in the address bar), then try again.";
    case 'OT_NO_DEVICES_FOUND':
    case 'OT_NO_VALID_CONSTRAINTS':
      return 'No microphone was found. Connect one and try again.';
    case 'OT_HARDWARE_UNAVAILABLE':
      return 'Your microphone or camera is being used by another app. Close it and try again.';
    default:
      return `Could not start your microphone: ${error.message}`;
  }
}

// --- Developer panels -------------------------------------------------------------
// "Behind the scenes" and the transcript are for developers: add ?debug to the URL.
const DEBUG = new URLSearchParams(location.search).has('debug');
ui.stagesDetails.hidden = !DEBUG;
ui.transcript.hidden = !DEBUG;
// Shown while Santa's talking face (Simli) is on screen instead of the still picture.
const FACE_CREDIT = "Santa's talking face is made live by Simli.";

// --- Backgrounds ----------------------------------------------------------------
// The Vonage Video SDK swaps the background behind the child, in their own browser.
// The server never sees their video, and none of this uses the server's CPU.

const BACKGROUNDS = [
  { id: 'none', label: 'Just me', emoji: '🙂' },
  { id: 'workshop', label: "Santa's workshop", src: 'images/bg-workshop.jpg' },
  { id: 'stable', label: 'Reindeer stable', src: 'images/bg-stable.jpg' },
  { id: 'sleigh', label: 'Sleigh ride', src: 'images/bg-sleigh.jpg' },
];
const BACKGROUND_KEY = 'call-santa-background';
let background = localStorage.getItem(BACKGROUND_KEY) || 'workshop';
if (!BACKGROUNDS.some((b) => b.id === background)) background = 'none';
let previewPublisher = null; // the camera preview while waiting in line

function backgroundsSupported() {
  return typeof OT !== 'undefined' && Boolean(OT.hasMediaProcessorSupport?.('video'));
}

async function applyBackground(publisher) {
  if (!publisher || !backgroundsSupported()) return;
  const chosen = BACKGROUNDS.find((b) => b.id === background);
  try {
    if (chosen?.src) {
      await publisher.applyVideoFilter({
        type: 'backgroundReplacement',
        backgroundImgUrl: new URL(chosen.src, location.href).href,
      });
    } else {
      await publisher.clearVideoFilter();
    }
  } catch (error) {
    // A slow or unsupported device: keep the plain camera rather than fail the call.
    console.warn('[santa] Could not change the background:', error.message);
  }
}

function renderBackgroundPickers() {
  for (const field of [ui.bgSetup, ui.bgCall]) {
    const picker = field.querySelector('.bg-picker');
    picker.replaceChildren(
      ...BACKGROUNDS.map((b) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.setAttribute('role', 'radio');
        button.setAttribute('aria-checked', String(b.id === background));
        const thumb = document.createElement('span');
        thumb.className = 'thumb';
        if (b.src) thumb.style.backgroundImage = `url("${b.src}")`;
        else thumb.textContent = b.emoji;
        const label = document.createElement('span');
        label.textContent = b.label;
        button.append(thumb, label);
        button.addEventListener('click', () => chooseBackground(b.id));
        return button;
      }),
    );
  }
  updateBackgroundVisibility();
}

function updateBackgroundVisibility() {
  const supported = backgroundsSupported();
  ui.bgSetup.hidden = !(supported && ui.useCamera.checked);
  ui.bgCall.hidden = !(supported && call?.useCamera);
}

async function chooseBackground(id) {
  background = id;
  localStorage.setItem(BACKGROUND_KEY, id);
  for (const button of document.querySelectorAll('.bg-picker button')) {
    const index = [...button.parentElement.children].indexOf(button);
    button.setAttribute('aria-checked', String(BACKGROUNDS[index].id === id));
  }
  await Promise.all([applyBackground(previewPublisher), applyBackground(call?.publisher)]);
}

// While waiting in line, show the child themselves in the chosen background.
function startPreview() {
  if (!ui.useCamera.checked || previewPublisher) return;
  ui.lobbyPreview.hidden = false;
  previewPublisher = OT.initPublisher(
    ui.lobbyPreview,
    {
      insertMode: 'append',
      width: '100%',
      height: '100%',
      publishAudio: false,
      audioSource: null,
      resolution: '640x360',
      style: { buttonDisplayMode: 'off', nameDisplayMode: 'off', audioLevelDisplayMode: 'off' },
    },
    (error) => {
      if (error) {
        console.warn('[santa] Camera preview failed:', error.message);
        stopPreview();
      } else {
        applyBackground(previewPublisher);
      }
    },
  );
}

function stopPreview() {
  try {
    previewPublisher?.destroy();
  } catch {}
  previewPublisher = null;
  ui.lobbyPreview.hidden = true;
  ui.lobbyPreview.replaceChildren();
}

ui.useCamera.addEventListener('change', updateBackgroundVisibility);
renderBackgroundPickers();

// --- Call flow -------------------------------------------------------------------

function createPublisher(useCamera) {
  return new Promise((resolve, reject) => {
    const publisher = OT.initPublisher(
      ui.publisher,
      {
        insertMode: 'append',
        width: '100%',
        height: '100%',
        name: 'You',
        videoSource: useCamera ? undefined : null, // null = audio only
        publishVideo: useCamera,
        // 16:9 to match the background images (the SDK stretches them to the video's
        // shape). Small, so the background swap stays light on the child's device.
        resolution: '640x360',
        style: {
          buttonDisplayMode: 'off',
          nameDisplayMode: 'off',
          audioLevelDisplayMode: 'off',
          archiveStatusDisplayMode: 'off',
        },
      },
      (error) => {
        if (error) {
          reject(new Error(mediaErrorMessage(error)));
          return;
        }
        if (useCamera) applyBackground(publisher);
        resolve(publisher);
      },
    );
    publisher.on('accessDialogOpened', () =>
      setStatus("Allow microphone access in your browser's prompt…"),
    );
    publisher.on('audioLevelUpdated', (event) => youLevel.update(event.audioLevel));
    publisher.on('mediaStopped', () => {
      if (call && !call.ending) endCall('Your microphone stopped (was it unplugged?).', true);
    });
  });
}

function joinSession({ applicationId, vonageSessionId, token }) {
  const session = OT.initSession(applicationId, vonageSessionId);
  call.session = session;
  session.on({
    streamCreated: (event) => onStreamCreated(event.stream),
    streamDestroyed: (event) => {
      if (roleOf(event.stream.connection) === 'agent' && call && !call.ending) {
        setStatus('Santa has left the call.');
      }
    },
    'signal:transcript': onTranscript,
    'signal:latency': onLatency,
    sessionReconnecting: () => setStatus('Network hiccup: reconnecting to Vonage Video…'),
    sessionReconnected: () => setStatus('Reconnected.'),
    sessionDisconnected: (event) => {
      if (call && !call.ending) {
        endCall(
          `Disconnected from Vonage Video (${event.reason}).`,
          event.reason !== 'clientDisconnected',
        );
      }
    },
  });

  setStatus('Connecting to Vonage Video…');
  return new Promise((resolve, reject) => {
    session.connect(token, (connectError) => {
      if (connectError) {
        reject(new Error(`Could not connect to Vonage Video: ${connectError.message}`));
        return;
      }
      if (!call.agentSubscriber) setStatus('Calling the North Pole…');
      session.publish(call.publisher, (publishError) =>
        publishError
          ? reject(new Error(`Could not publish your microphone: ${publishError.message}`))
          : resolve(),
      );
    });
  });
}

// The server sends one signal per turn. Only accept signals from the server
// (event.from is null), not ones another participant could send.
function onTranscript(event) {
  if (event.from) return;
  let line;
  try {
    line = JSON.parse(event.data);
  } catch {
    return;
  }
  if (typeof line?.text !== 'string') return;
  // Fixed lines (the greeting and farewell) are spoken a sentence at a time, so they
  // arrive in pieces. Back-to-back pieces from him belong in one bubble.
  const last = ui.transcriptLines.lastElementChild;
  if (line.role === 'agent' && last?.classList.contains('said') && !last.dataset.interrupted) {
    last.querySelector('span').textContent += ` ${line.text}`;
    if (line.interrupted) markInterrupted(last);
    return;
  }
  const item = document.createElement('li');
  item.className = line.role === 'user' ? 'heard' : 'said';
  const label = document.createElement('strong');
  label.textContent = line.role === 'user' ? 'You' : 'Santa';
  const text = document.createElement('span');
  text.textContent = line.text;
  item.append(label, text);
  if (line.interrupted) markInterrupted(item);
  ui.transcriptLines.append(item);
  if (ui.transcript.open) item.scrollIntoView({ block: 'nearest' });
  // Your words reached the agent, and his reply hasn't started: he's thinking.
  if (call && line.role === 'user') call.thinking = true;
  if (call && line.role === 'agent') call.heardAgent = true;
}

function markInterrupted(item) {
  item.dataset.interrupted = 'true';
  const note = document.createElement('em');
  note.textContent = ' (interrupted: only the words you heard)';
  item.append(note);
}

// One per reply, sent when the agent starts speaking: how long you waited and where
// the time went. Same rule as transcripts: only from the server.
function onLatency(event) {
  if (event.from) return;
  let timing;
  try {
    timing = JSON.parse(event.data);
  } catch {
    return;
  }
  if (!Array.isArray(timing?.stages) || typeof timing.total !== 'number') return;
  const item = document.createElement('li');
  item.className = 'timing';
  const total = document.createElement('strong');
  total.textContent = `Replied after ${timing.total.toFixed(2)} s`;
  const bar = document.createElement('span');
  bar.className = 'bar';
  bar.setAttribute('aria-hidden', 'true');
  const parts = document.createElement('span');
  parts.className = 'parts';
  for (const { stage, secs } of timing.stages) {
    const kind = stage.toLowerCase().replace(/[^a-z]/g, '');
    const segment = document.createElement('span');
    segment.className = `seg ${kind}`;
    segment.style.flexGrow = String(Math.max(secs, 0.001));
    bar.append(segment);
    const part = document.createElement('span');
    part.className = `part ${kind}`;
    part.textContent = `${stage} ${secs.toFixed(2)}`;
    parts.append(part);
  }
  item.append(total, bar, parts);
  ui.transcriptLines.append(item);
  if (ui.transcript.open) item.scrollIntoView({ block: 'nearest' });
}

function onStreamCreated(stream) {
  const role = roleOf(stream.connection);
  if (role !== 'agent') {
    console.info(`[demo] Ignoring a stream from a "${role}" participant`);
    return;
  }
  if (!call || call.agentSubscriber) return;

  setStatus('Santa picked up!');
  // With Simli on the server, his stream has video: a talking portrait in his frame.
  // Without it, his stream is audio only and the still illustration stays.
  const avatar = stream.hasVideo;
  const subscriber = call.session.subscribe(
    stream,
    avatar ? ui.agentVideo : ui.agentMedia,
    {
      insertMode: 'append',
      width: avatar ? '100%' : 1,
      height: avatar ? '100%' : 1,
      fitMode: 'cover',
      subscribeToVideo: avatar,
      style: {
        audioBlockedDisplayMode: 'off', // we show our own "enable audio" button
        buttonDisplayMode: 'off',
        nameDisplayMode: 'off',
        audioLevelDisplayMode: 'off',
        videoDisabledDisplayMode: 'off',
      },
    },
    (error) => {
      if (error) {
        endCall(`Could not hear Santa: ${error.message}`, true);
      } else if (subscriber.isAudioBlocked()) {
        offerAudioUnblock();
      } else {
        signalReady();
      }
    },
  );
  call.agentSubscriber = subscriber;
  subscriber.on('videoElementCreated', (event) => {
    // The SDK creates a video element for audio-only streams too: keep the still
    // portrait unless his stream really has video.
    if (!avatar) return;
    ui.agentTile.classList.add('live');
    ui.setupCredit.textContent = FACE_CREDIT;
    // With video, the SDK's audioLevelUpdated stayed at 0 in testing, so measure his
    // voice from the stream itself.
    call.stopLevelMeter = measureAudioLevel(event.element.srcObject, (level) =>
      agentLevel.update(level),
    );
  });
  subscriber.on('audioBlocked', offerAudioUnblock);
  subscriber.on('audioUnblocked', () => {
    ui.enableAudio.hidden = true;
    signalReady();
  });
  subscriber.on('audioLevelUpdated', (event) => agentLevel.update(event.audioLevel));
}

function offerAudioUnblock() {
  ui.enableAudio.hidden = false;
  setStatus('Your browser blocked audio playback. Click the button to hear Santa.');
}

// Tell the server the agent's audio can play here. The agent greets you only after this.
async function signalReady() {
  if (!call || call.ready || call.ending) return;
  call.ready = true;
  setStatus('Ringing Santa…');
  try {
    // Our connection ID lets the server send transcript signals to this page only.
    const connectionId = call.session.connection?.connectionId;
    await api(`/api/sessions/${call.id}/ready`, {
      method: 'POST',
      key: call.key,
      body: connectionId ? { connectionId } : undefined,
    });
    call.live = true;
    call.statusTimer = setInterval(renderLiveStatus, 250);
    renderLiveStatus();
  } catch (error) {
    endCall(error.message, true);
  }
}

// Status while talking, derived from the real audio levels of both streams and the
// transcript signals. It only says what is actually happening.
function renderLiveStatus() {
  if (!call?.live || call.ending) return;
  const speaking = agentLevel.speaking;
  ui.agentTile.classList.toggle('speaking', speaking);
  if (speaking) call.thinking = false;
  // The greeting is over once his first words have arrived and his audio has stopped.
  if (!speaking && call.heardAgent) call.greeted = true;
  if (call.agentMode === 'echo') {
    setStatusQuietly(
      'Echo diagnostic: you should have heard a beep. Now speak and you will hear yourself.',
    );
  } else if (speaking && !call.greeted) {
    // The greeting carries the disclosure, so the server doesn't let it be cut short.
    setStatusQuietly('Santa is saying hello!');
  } else if (speaking) {
    setStatusQuietly('Santa is talking…');
  } else if (call.muted) {
    setStatusQuietly("You're muted, so he can't hear you.");
  } else if (youLevel.speaking) {
    setStatusQuietly('Santa is listening…');
  } else if (call.thinking) {
    setStatusQuietly('Santa is thinking… ho ho hmm…');
  } else {
    setStatusQuietly('Your turn! Talk to Santa.');
  }
}

function setStatusQuietly(text) {
  if (ui.status.textContent !== text) ui.status.textContent = text;
}

function startPolling() {
  const current = call;
  current.poll = setInterval(async () => {
    if (current.ending) return;
    let status;
    try {
      status = await api(`/api/sessions/${current.id}`, { key: current.key });
    } catch (error) {
      if (current.ending) return;
      if (error.status === 404) {
        endCall('The server no longer knows this session (did it restart?).', true, {
          serverEnded: true,
        });
      } else if (++current.pollFailures >= 3) {
        endCall('Lost contact with the demo server.', true, { serverEnded: true });
      }
      return;
    }
    if (current.ending) return; // the user left while this request was in flight
    current.pollFailures = 0;
    ui.agentHearing.hidden = !status.agent.hearingUser;
    current.deadline = Date.now() + status.secondsRemaining * 1000;
    if (status.state === 'ended' || status.state === 'failed') {
      const message = END_MESSAGES[status.endReason] || 'The session ended.';
      const detail = status.error ? ` ${status.error}` : '';
      endCall(message + detail, status.state === 'failed', { serverEnded: true });
    }
  }, 2000);
}

function startCountdown() {
  const current = call;
  const tick = () => {
    const seconds = Math.max(0, Math.round((current.deadline - Date.now()) / 1000));
    ui.timeLeft.textContent = `Santa can talk for ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')} more`;
  };
  tick();
  current.countdown = setInterval(tick, 1000);
}

function showCallUi() {
  ui.setup.hidden = true;
  ui.call.hidden = false;
  ui.publisher.hidden = !call.useCamera;
  ui.youPlaceholder.hidden = call.useCamera;
  ui.camera.hidden = !call.useCamera;
  updateBackgroundVisibility();
  ui.camera.textContent = 'Camera off';
  ui.guestLabel.textContent = ui.guestName.value.trim() || 'You';
  ui.mute.textContent = 'Mute';
  ui.leave.textContent = '📞 Hang up';
  ui.mute.setAttribute('aria-pressed', 'false');
  ui.mutedBadge.hidden = true;
  ui.agentHearing.hidden = true;
}

// --- The line for Santa ------------------------------------------------------------

let ticket = null; // {id, key, poll} while waiting in line

function minutesText(seconds) {
  if (seconds < 45) return 'less than a minute';
  const minutes = Math.round(seconds / 60);
  return minutes === 1 ? 'about 1 minute' : `about ${minutes} minutes`;
}

// The start screen: is Santa free, or how long is the line?
async function refreshSantaStatus() {
  if (call || ticket) return;
  try {
    const lobby = await api('/api/lobby');
    ui.santaStatus.classList.toggle('busy', !lobby.santaFree);
    ui.santaStatus.textContent = lobby.santaFree
      ? '🟢 Santa is free to talk!'
      : lobby.waiting > 0
        ? `🔴 Santa is on a call. ${lobby.waiting} waiting, ${minutesText(lobby.waitSeconds)}.`
        : `🔴 Santa is on a call. You'd be next, ${minutesText(lobby.waitSeconds)}.`;
  } catch {
    ui.santaStatus.textContent = '';
  }
}

function showLobby(waiting) {
  ui.lobby.hidden = !waiting;
  ui.start.hidden = waiting;
  ui.santaStatus.hidden = waiting;
}

function renderTicket(status) {
  ui.lobbyStatus.classList.toggle('your-turn', status.state === 'your_turn');
  if (status.state === 'waiting') {
    const place = status.position === 1 ? "You're next" : `You're number ${status.position} in line`;
    ui.lobbyStatus.textContent = `${place}, ${minutesText(status.waitSeconds)}.`;
    document.title = `#${status.position} in line · Call Santa · Vonage`;
  } else if (status.state === 'your_turn') {
    ui.lobbyStatus.textContent = "It's your turn! Ringing Santa…";
  }
}

// Join the line and resolve once it's our turn. Rejects if we leave or lose our place.
function waitInLine() {
  return new Promise(async (resolve, reject) => {
    let joined;
    try {
      joined = await api('/api/lobby', { method: 'POST', body: {} });
    } catch (error) {
      reject(error);
      return;
    }
    if (joined.state === 'your_turn') {
      resolve({ id: joined.ticketId, key: joined.ticketKey });
      return;
    }
    ticket = { id: joined.ticketId, key: joined.ticketKey, reject };
    showLobby(true);
    startPreview();
    renderTicket(joined);
    ticket.poll = setInterval(async () => {
      const mine = ticket;
      if (!mine) return;
      try {
        const status = await api(`/api/lobby/${mine.id}`, { key: mine.key });
        if (ticket !== mine) return;
        renderTicket(status);
        if (status.state === 'your_turn') {
          clearInterval(mine.poll);
          ticket = null;
          resolve({ id: mine.id, key: mine.key });
        } else if (status.state === 'expired') {
          throw new ApiError(404, 'Your place in line expired. Please join again.');
        }
      } catch (error) {
        if (ticket !== mine) return;
        clearInterval(mine.poll);
        ticket = null;
        reject(error);
      }
    }, 2000);
  });
}

// Two short rings, like a phone, when it's your turn after waiting.
function ring() {
  try {
    const audio = new AudioContext();
    for (const at of [0, 0.5]) {
      const tone = audio.createOscillator();
      const gain = audio.createGain();
      tone.frequency.value = 880;
      gain.gain.setValueAtTime(0.0001, audio.currentTime + at);
      gain.gain.exponentialRampToValueAtTime(0.2, audio.currentTime + at + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, audio.currentTime + at + 0.35);
      tone.connect(gain).connect(audio.destination);
      tone.start(audio.currentTime + at);
      tone.stop(audio.currentTime + at + 0.4);
    }
    setTimeout(() => audio.close(), 1500);
  } catch {}
}

function leaveLine(message = '') {
  const mine = ticket;
  if (!mine) return;
  clearInterval(mine.poll);
  ticket = null;
  // keepalive lets this go out even when the tab is closing.
  api(`/api/lobby/${mine.id}/leave`, { method: 'POST', key: mine.key, keepalive: true }).catch(
    () => {},
  );
  mine.reject(Object.assign(new ApiError(0, message), { left: true }));
}

ui.leaveLobby.addEventListener('click', () => leaveLine());
window.addEventListener('pagehide', () => leaveLine());

async function start() {
  clearError();
  const problem = preflightProblem();
  if (problem) {
    showError(problem);
    return;
  }
  ui.start.disabled = true;
  let turn;
  try {
    // Ask for the microphone now, not when Santa picks up, so the prompt doesn't
    // eat into the turn. The test stream is closed right away.
    setStatus('Asking for microphone access…');
    const test = await navigator.mediaDevices.getUserMedia({ audio: true }).catch((error) => {
      throw new ApiError(
        0,
        error.name === 'NotAllowedError'
          ? "Santa needs to hear you! Allow the microphone in your browser's site settings (the icon in the address bar), then try again."
          : "Santa couldn't find a microphone. Plug one in, then try again.",
      );
    });
    test.getTracks().forEach((track) => track.stop());
    const waited = Boolean(await api('/api/lobby').then((l) => !l.santaFree).catch(() => false));
    turn = await waitInLine();
    if (waited) ring();
  } catch (error) {
    stopPreview();
    showLobby(false);
    document.title = 'Call Santa · Vonage';
    ui.start.disabled = false;
    if (!error.left) showError(error.message, error.problems || []);
    refreshSantaStatus();
    return;
  }
  stopPreview(); // free the camera for the call's own stream
  showLobby(false);
  document.title = 'Call Santa · Vonage';
  call = {
    useCamera: ui.useCamera.checked,
    muted: false,
    ready: false,
    live: false,
    thinking: false,
    greeted: false,
    heardAgent: false,
    ending: false,
    pollFailures: 0,
  };
  youLevel.reset();
  agentLevel.reset();
  ui.transcriptLines.replaceChildren();
  ui.transcript.open = false;

  try {
    setStatus('Asking for microphone access…');
    call.publisher = await createPublisher(call.useCamera);

    setStatus('Starting a session…');
    const options =
      room.catalog && room.catalog.agentMode !== 'echo' ? currentOptions() : undefined;
    const created = await api('/api/sessions', {
      method: 'POST',
      body: { ...(options ? { options } : {}), ticket: turn },
    });
    Object.assign(call, { id: created.id, key: created.sessionKey, agentMode: created.agentMode });
    call.deadline = Date.now() + created.maxSessionSeconds * 1000;

    showCallUi();
    renderCallSummary(created.options);
    startPolling();
    startCountdown();
    await joinSession(created);
  } catch (error) {
    await endCall(error.message, true, { problems: error.problems || [] });
  }
}

async function endCall(message, isError = false, { serverEnded = false, problems = [] } = {}) {
  if (!call || call.ending) return;
  const ending = call;
  ending.ending = true;
  clearInterval(ending.poll);
  clearInterval(ending.countdown);
  clearInterval(ending.statusTimer);
  ending.stopLevelMeter?.();

  // Leave the Vonage session right away; stopping the agent can take a few seconds.
  try {
    ending.session?.disconnect();
  } catch {}
  try {
    ending.publisher?.destroy();
  } catch {}
  if (ending.id && !serverEnded) {
    setStatus('Ending the session…');
    try {
      await api(`/api/sessions/${ending.id}/end`, { method: 'POST', key: ending.key });
    } catch (error) {
      console.warn('[demo] Could not end the session cleanly:', error.message);
    }
  }

  call = null;
  ui.agentTile.classList.remove('speaking', 'live');
  ui.setupCredit.textContent = room.persona?.portrait?.credit || '';
  ui.agentVideo.replaceChildren();
  ui.call.hidden = true;
  ui.bgCall.hidden = true;
  ui.setup.hidden = false;
  ui.start.disabled = false;
  refreshSantaStatus();
  ui.enableAudio.hidden = true;
  ui.timeLeft.textContent = '';
  setStatus(message);
  if (isError) showError(message, problems);
}

// --- Controls --------------------------------------------------------------------

ui.start.addEventListener('click', start);
refreshSantaStatus();
setInterval(refreshSantaStatus, 10000);

ui.leave.addEventListener('click', async () => {
  if (!call || call.ending) return;
  // A second click, or Santa hasn't said hello yet: hang up right away.
  if (call.sayingGoodbye || !call.ready) {
    endCall('Santa said goodbye. Merry Christmas!');
    return;
  }
  call.sayingGoodbye = true;
  ui.leave.textContent = '📞 Hang up now';
  setStatus('Santa is saying goodbye…');
  try {
    const { goodbye } = await api(`/api/sessions/${call.id}/goodbye`, {
      method: 'POST',
      key: call.key,
    });
    if (!goodbye) throw new Error('no goodbye');
  } catch {
    endCall('Santa said goodbye. Merry Christmas!');
    return;
  }
  // The server ends the call once his goodbye has played; polling notices. If it
  // takes too long, hang up anyway.
  const mine = call;
  setTimeout(() => {
    if (call === mine && !mine.ending) endCall('Santa said goodbye. Merry Christmas!');
  }, 8000);
});

ui.mute.addEventListener('click', () => {
  if (!call?.publisher) return;
  call.muted = !call.muted;
  call.publisher.publishAudio(!call.muted);
  ui.mute.textContent = call.muted ? 'Unmute' : 'Mute';
  ui.mute.setAttribute('aria-pressed', String(call.muted));
  ui.mutedBadge.hidden = !call.muted;
  renderLiveStatus();
});

ui.camera.addEventListener('click', () => {
  if (!call?.publisher) return;
  const on = ui.camera.textContent === 'Camera on';
  call.publisher.publishVideo(on);
  ui.camera.textContent = on ? 'Camera off' : 'Camera on';
});

ui.enableAudio.addEventListener('click', async () => {
  try {
    await OT.unblockAudio(); // must run inside a click handler
  } catch (error) {
    showError(`Could not enable audio: ${error.message}`);
  }
});

// Best effort: stop the agent if the tab closes. No navigation, no prompts.
window.addEventListener('pagehide', () => {
  if (call?.id && !call.ending) {
    api(`/api/sessions/${call.id}/end`, { method: 'POST', key: call.key, keepalive: true }).catch(
      () => {},
    );
  }
});

loadPersona();
loadWaitingRoom();
