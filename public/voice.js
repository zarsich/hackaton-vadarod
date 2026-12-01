import { icon } from './ui.js';

export function bindVoice({ button, input, status, hint, onInput }) {
  const Recognition = globalThis.SpeechRecognition ?? globalThis.webkitSpeechRecognition;
  let active;
  let listening = false;

  function show(message = '') {
    status.textContent = message;
    status.hidden = !message;
    hint.hidden = Boolean(message);
    button.replaceChildren(icon(listening ? 'stop' : 'mic', 19));
    button.setAttribute('aria-label', listening ? 'Остановить запись' : 'Голосовой ввод');
    button.setAttribute('aria-pressed', String(listening));
  }

  function cancel() {
    const recognition = active;
    active = null;
    listening = false;
    recognition?.abort();
    show();
  }

  button.addEventListener('click', () => {
    if (!Recognition || !('processLocally' in Recognition.prototype)) {
      show('Локальное распознавание недоступно. Введите запрос текстом.');
      input.focus();
      return;
    }
    if (active) {
      if (!listening) return;
      listening = false;
      show('Завершаю распознавание…');
      active.stop();
      return;
    }

    const recognition = new Recognition();
    recognition.processLocally = true;
    const prefix = input.value.trimEnd();
    active = recognition;
    recognition.lang = 'ru-RU';
    recognition.interimResults = true;
    recognition.continuous = false;
    let transcript = '';
    let failed = false;
    show('Подключаю микрофон…');
    recognition.onstart = () => {
      if (active !== recognition) return;
      listening = true;
      show('Слушаю…');
    };
    recognition.onresult = event => {
      if (active !== recognition) return;
      transcript = Array.from(event.results, result => result[0].transcript).join(' ').trim();
      input.value = [prefix, transcript].filter(Boolean).join(' ').slice(0, input.maxLength);
      onInput();
    };
    recognition.onerror = event => {
      if (active !== recognition) return;
      failed = true;
      listening = false;
      const errors = {
        'not-allowed': 'Разрешите доступ к микрофону или введите запрос текстом.',
        'service-not-allowed': 'Браузер заблокировал распознавание речи. Можно продолжить текстом.',
        'audio-capture': 'Микрофон недоступен. Можно продолжить текстом.',
        'no-speech': 'Речь не распознана. Попробуйте ещё раз.',
      };
      show(errors[event.error] ?? 'Не удалось распознать речь. Попробуйте ещё раз или продолжите текстом.');
    };
    recognition.onend = () => {
      if (active !== recognition) return;
      active = null;
      listening = false;
      if (!failed) show(transcript ? 'Проверьте текст перед отправкой.' : 'Речь не распознана. Попробуйте ещё раз.');
    };
    try {
      recognition.start();
    } catch {
      cancel();
      show('Не удалось включить микрофон. Можно продолжить текстом.');
    }
  });
  input.addEventListener('input', () => cancel());
  show();
  return { cancel };
}
