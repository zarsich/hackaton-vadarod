import {icon} from './icons.js';

export function bindServerVoice({button, input, status, hint, onInput, formatTranscript, label:idleLabel='Голосовой ввод'}) {
  let active;
  const idleMessage = 'Голос распознаётся на сервере Saldo.';
  function show(message = idleMessage) {
    const recording = active?.recorder?.state === 'recording';
    const label = recording ? 'Остановить запись' : active ? 'Отменить голосовой ввод' : idleLabel;
    button.title = active ? label : idleMessage;
    button.setAttribute('aria-label', label);
    button.setAttribute('aria-pressed', String(Boolean(active)));
    button.innerHTML = icon(active ? 'stop' : 'mic', 19);
    status.hidden = !message;
    status.textContent = message;
    if (hint) hint.hidden = true;
  }
  function release(task) {
    clearTimeout(task.timer);
    task.stream?.getTracks().forEach(track => track.stop());
  }
  function cancel() {
    const task = active;
    active = null;
    if (task) {
      task.controller.abort();
      if (task.recorder?.state === 'recording') task.recorder.stop();
      release(task);
    }
    show(formatTranscript?'':idleMessage);
  }
  async function finish(task) {
    release(task);
    if (active !== task) return;
    show('Распознаём на сервере Saldo…');
    task.timer = setTimeout(() => task.controller.abort(), 90000);
    try {
      const audio = new Blob(task.chunks, {type: task.recorder.mimeType || 'application/octet-stream'});
      if (!audio.size || audio.size > 5 * 1024 * 1024) throw Error('Запишите короткую фразу до 29 секунд.');
      const response = await fetch('/api/stt', {method:'POST', body:audio, signal:task.controller.signal});
      const result = await response.json();
      if (!response.ok) throw Error(result.error || 'Сервис распознавания недоступен.');
      if (active !== task) return;
      active = null;
      const transcript = result.text?.trim();
      let updated=false;
      if (transcript && input.value === task.prefix) {
        const separator = task.prefix && !/\s$/.test(task.prefix) ? ' ' : '';
        const value = formatTranscript ? formatTranscript(transcript) : task.prefix + separator + transcript;
        if (value){
          input.value = value.slice(0, input.maxLength > 0 ? input.maxLength : 2000);
          onInput();
          updated=true;
        }
      }
      if(formatTranscript&&transcript)show(updated?'Поле заполнено. Проверьте значение.':'Не удалось заполнить поле. Попробуйте ещё раз или введите значение вручную.');
      else show(transcript?'Текст добавлен. Проверьте его перед отправкой.':'Речь не распознана. Попробуйте ещё раз.');
    } catch (error) {
      if (active !== task) return;
      active = null;
      show(error.name === 'AbortError' ? 'Время распознавания истекло.' : error.message);
    } finally { clearTimeout(task.timer); }
  }
  async function click() {
    if (active) {
      if (active.recorder?.state === 'recording') active.recorder.stop();
      else cancel();
      return;
    }
    const task = {controller:new AbortController(), prefix:input.value, chunks:[]};
    active = task;
    show('Подключаем микрофон…');
    try {
      task.stream = await navigator.mediaDevices.getUserMedia({audio:true});
      if (active !== task) { release(task); return; }
      const mimeType = ['audio/webm;codecs=opus','audio/mp4','audio/ogg;codecs=opus']
        .find(type => MediaRecorder.isTypeSupported?.(type));
      const recorder = new MediaRecorder(task.stream, mimeType ? {mimeType} : undefined);
      task.recorder = recorder;
      recorder.ondataavailable = ev => { if (ev.data.size && active === task) task.chunks.push(ev.data); };
      recorder.onstop = () => { void finish(task); };
      recorder.onerror = () => { if (active === task) { cancel(); show('Не удалось записать звук. Попробуйте ещё раз.'); } };
      recorder.start();
      task.timer = setTimeout(() => { if (recorder.state === 'recording') recorder.stop(); }, 29000);
      show('Слушаем до 29 секунд. Нажмите ещё раз, чтобы закончить.');
    } catch {
      if (active === task) { cancel(); show('Проверьте доступ к микрофону в браузере и системе.'); }
    }
  }
  button.addEventListener('click', click);
  input.addEventListener('input', cancel);
  show(formatTranscript?'':idleMessage);
  return {cancel};
}
