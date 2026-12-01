import { icon } from './ui.js';

const language = 'ru-RU';
const setupLabel = 'Подготовить локальный русский пакет';
const localModelHint = 'Установите локальную русскую языковую модель в настройках браузера или ОС, затем повторите. Можно ввести запрос текстом.';
const errorMessages = {
  'not-allowed': 'Разрешите доступ к микрофону в настройках браузера или введите запрос текстом.',
  'service-not-allowed': 'Браузер заблокировал локальное распознавание. Разрешите его в настройках или продолжите текстом.',
  'audio-capture': 'Микрофон не найден или недоступен. Проверьте подключение и системные разрешения либо продолжите текстом.',
  'no-speech': 'Речь не распознана. Попробуйте ещё раз или введите запрос текстом.',
  'language-not-supported': localModelHint,
  network: 'Локальное распознавание не выполнено. Облачный режим не используется; попробуйте ещё раз или продолжите текстом.',
};

export function bindVoice({ button, input, status, hint, onInput }) {
  const Recognition = globalThis.SpeechRecognition ?? globalThis.webkitSpeechRecognition;
  const setup = document.getElementById('voice-setup');
  let active = null;
  let preparing = null;
  let setupState = '';

  function show(message = '') {
    const listening = active?.phase === 'listening';
    const label = active ? listening ? 'Остановить запись' : 'Отменить голосовой ввод' : 'Голосовой ввод';
    status.textContent = message;
    status.hidden = !message;
    hint.hidden = Boolean(message);
    button.replaceChildren(icon(active ? 'stop' : 'mic', 19));
    button.setAttribute('aria-label', label);
    button.setAttribute('aria-pressed', String(Boolean(active)));
    button.title = label;
  }

  function showSetup(state = '') {
    setupState = state;
    if (!setup) return;
    setup.hidden = !state;
    setup.disabled = state === 'downloading' || Boolean(preparing);
    setup.textContent = state === 'downloading' ? 'Локальный пакет загружается…' :
      preparing ? 'Подготавливаю локальный пакет…' : setupLabel;
  }

  function finish(session, message) {
    if (active !== session) return;
    active = null;
    session.phase = 'done';
    show(message);
  }

  function abort(recognition) {
    try { recognition?.abort(); } catch { /* Recognition may not have started yet. */ }
  }

  function cancel() {
    const session = active;
    active = null;
    preparing = null;
    showSetup();
    if (session) {
      session.phase = 'cancelled';
      abort(session.recognition);
    }
    show();
  }

  function unavailable(message) {
    show(message);
    input.focus({ preventScroll: true });
  }

  async function prepareLocalModel() {
    if (preparing || setupState !== 'downloadable') return;
    if (typeof Recognition?.install !== 'function' || globalThis.isSecureContext !== true) {
      showSetup();
      unavailable(`Браузер не поддерживает подготовку пакета на этой странице. ${localModelHint}`);
      return;
    }

    const task = {};
    preparing = task;
    showSetup('downloadable');
    show('Подготавливаю пакет по вашему разрешению. Скачивается только языковая модель, не аудио. Микрофон не включается.');
    let installed;
    try {
      installed = await Recognition.install({ langs: [language], processLocally: true, quality: 'command' });
    } catch {
      if (preparing !== task) return;
      preparing = null;
      showSetup('downloadable');
      show('Не удалось подготовить локальный русский пакет. Попробуйте ещё раз или введите запрос текстом.');
      return;
    }
    if (preparing !== task) return;
    preparing = null;
    if (!installed) {
      showSetup('downloadable');
      show('Браузер не подготовил локальный русский пакет. Повторите попытку или введите запрос текстом.');
      return;
    }
    showSetup();
    show('Локальный русский пакет подготовлен. Нажмите «Голосовой ввод», чтобы включить микрофон, или продолжите текстом.');
    button.focus({ preventScroll: true });
  }

  async function begin() {
    if (preparing) return;
    showSetup();
    if (typeof Recognition !== 'function' || !Recognition.prototype || !('processLocally' in Recognition.prototype)) {
      unavailable('Браузер не поддерживает локальное распознавание речи. Обновите браузер или введите запрос текстом.');
      return;
    }
    if (globalThis.isSecureContext !== true) {
      unavailable('Голосовой ввод требует HTTPS или localhost. Введите запрос текстом.');
      return;
    }

    const session = { phase: 'checking', recognition: null, prefix: '', transcript: '' };
    active = session;
    show('Проверяю локальную русскую модель…');

    if (typeof Recognition.available === 'function') {
      let available;
      try {
        available = await Recognition.available({ langs: [language], processLocally: true, quality: 'command' });
      } catch {
        if (active === session) finish(session, `Не удалось проверить локальную модель. ${localModelHint}`);
        return;
      }
      if (active !== session) return;
      if (available === 'downloadable') {
        if (typeof Recognition.install === 'function' && setup) {
          finish(session, 'Нужна подготовка русского пакета. Отдельная кнопка скачает только языковую модель, не аудио. Микрофон не включается.');
          showSetup('downloadable');
          setup.focus({ preventScroll: true });
        } else {
          finish(session, `Браузер не поддерживает подготовку пакета на этой странице. ${localModelHint}`);
          input.focus({ preventScroll: true });
        }
        return;
      }
      if (available === 'downloading') {
        finish(session, 'Русский пакет уже загружается: скачивается только языковая модель, не аудио. После завершения повторите голосовой ввод или продолжите текстом.');
        if (typeof Recognition.install === 'function') showSetup('downloading');
        return;
      }
      if (available !== 'available' && available !== true) {
        finish(session, localModelHint);
        input.focus({ preventScroll: true });
        return;
      }
    }

    let recognition;
    try {
      recognition = new Recognition();
      recognition.processLocally = true;
    } catch {
      finish(session, 'Не удалось включить локальное распознавание. Обновите браузер или введите запрос текстом.');
      return;
    }
    if (recognition.processLocally !== true) {
      finish(session, 'Браузер не разрешил локальный режим. Облачное распознавание отключено; введите запрос текстом.');
      return;
    }

    session.recognition = recognition;
    session.prefix = input.value;
    recognition.lang = language;
    recognition.interimResults = false;
    recognition.continuous = false;

    recognition.onstart = () => {
      if (active !== session || session.phase !== 'starting') return;
      session.phase = 'listening';
      show('Слушаю… Нажмите кнопку ещё раз, чтобы остановить.');
    };
    recognition.onspeechend = () => {
      if (active !== session || session.phase !== 'listening') return;
      session.phase = 'stopping';
      show('Обрабатываю речь…');
    };
    recognition.onresult = event => {
      if (active !== session) return;
      const transcript = Array.from(event.results)
        .filter(result => result.isFinal)
        .map(result => result[0]?.transcript?.trim() ?? '')
        .filter(Boolean)
        .join(' ')
        .trim();
      if (!transcript) return;
      session.transcript = transcript;
      const separator = session.prefix && !/\s$/.test(session.prefix) ? ' ' : '';
      const value = `${session.prefix}${separator}${transcript}`;
      input.value = input.maxLength >= 0 ? value.slice(0, input.maxLength) : value;
      onInput();
    };
    recognition.onerror = event => {
      if (active !== session) return;
      active = null;
      session.phase = 'error';
      show(errorMessages[event.error] ?? 'Не удалось распознать речь локально. Попробуйте ещё раз или продолжите текстом.');
    };
    recognition.onend = () => {
      if (active !== session) return;
      finish(session, session.transcript ?
        'Текст добавлен. Проверьте и отредактируйте его перед отправкой.' :
        'Речь не распознана. Попробуйте ещё раз или введите запрос текстом.');
    };

    session.phase = 'starting';
    show('Подключаю микрофон…');
    try {
      recognition.start();
    } catch {
      abort(recognition);
      finish(session, 'Не удалось включить микрофон. Проверьте разрешение или продолжите текстом.');
    }
  }

  button.addEventListener('click', () => {
    if (!active) {
      void begin();
      return;
    }
    const session = active;
    if (session.phase !== 'listening') {
      cancel();
      show('Голосовой ввод отменён.');
      return;
    }
    session.phase = 'stopping';
    show('Обрабатываю речь…');
    try {
      session.recognition.stop();
    } catch {
      cancel();
      show('Не удалось завершить распознавание. Проверьте текст или попробуйте ещё раз.');
    }
  });
  setup?.addEventListener('click', () => { void prepareLocalModel(); });
  input.addEventListener('input', cancel);
  show();
  return { cancel };
}
